import test from 'node:test';
import assert from 'node:assert/strict';
import type { StorageLike } from '../../src/web/lib/session-storage.ts';
import {
  OFFLINE_ACTION_QUEUE_STORAGE_KEY,
  classifyReplayErrorStatus,
  enqueueOfflineAction,
  persistOfflineQueue,
  readOfflineQueue,
  replayOfflineQueue,
  type QueuedOfflineAction,
} from '../../src/web/lib/offline-queue.ts';
import {
  OFFLINE_QUEUE_IDB_CREATED_AT_INDEX,
  OFFLINE_QUEUE_IDB_NAME,
  OFFLINE_QUEUE_IDB_STORE,
  OFFLINE_QUEUE_IDB_TENANT_INDEX,
  createPersistentOfflineQueueAdapter,
  mergeOfflineActionLists,
  sortQueuedActionsFifo,
} from '../../src/web/lib/offline-queue-idb.ts';
import { resolveNetworkStatusPresentation } from '../../src/web/lib/workspace-context.ts';

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem(key: string): string | null {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      store.set(key, value);
    },
    removeItem(key: string): void {
      store.delete(key);
    },
  };
}

const WEIGH_ACTION: QueuedOfflineAction = {
  id: 'CMD-WEIGH-1',
  type: 'submit-weighing',
  tenantId: 'TEN-MUN',
  createdAt: '2026-11-26T08:00:00.000Z',
  label: 'Weigh 6 boxes (150 kg)',
  payload: {
    commandId: 'CMD-WEIGH-1',
    vesselId: 'VSL-01',
    speciesId: 'SPC-01',
    totalBoxes: 6,
    netGrams: '150000',
    weightSource: 'BLE_SCALE',
    coreTempC: 1.8,
  },
};

const LEDGER_ACTION: QueuedOfflineAction = {
  id: 'CMD-LEDGER-1',
  type: 'approve-ledger',
  tenantId: 'TEN-MUN',
  createdAt: '2026-11-26T08:02:00.000Z',
  label: 'Approve reversal REV-001',
  payload: {
    reversalId: 'REV-001',
  },
};

const OTHER_TENANT_ACTION: QueuedOfflineAction = {
  id: 'CMD-WEIGH-OTHER',
  type: 'submit-weighing',
  tenantId: 'TEN-VYP',
  createdAt: '2026-11-26T08:03:00.000Z',
  label: 'Weigh 4 boxes at Vypin',
  payload: {
    commandId: 'CMD-WEIGH-OTHER',
    vesselId: 'VSL-99',
    speciesId: 'SPC-01',
    totalBoxes: 4,
    netGrams: '100000',
  },
};

test('persistOfflineQueue and readOfflineQueue round-trip valid actions and ignore corrupted entries', () => {
  const storage = createMemoryStorage();
  assert.equal(persistOfflineQueue(storage, [WEIGH_ACTION, LEDGER_ACTION]), true);

  const restored = readOfflineQueue(storage);
  assert.equal(restored.length, 2);
  assert.equal(restored[0]?.type, 'submit-weighing');
  assert.equal(restored[1]?.type, 'approve-ledger');

  // Corrupt one entry and ensure valid entries still load safely
  storage.setItem(
    OFFLINE_ACTION_QUEUE_STORAGE_KEY,
    JSON.stringify([WEIGH_ACTION, { id: 'bad', type: 'unknown' }, null])
  );
  const filtered = readOfflineQueue(storage);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]?.id, 'CMD-WEIGH-1');

  // Clearing queue removes storage key cleanly
  assert.equal(persistOfflineQueue(storage, []), true);
  assert.equal(storage.getItem(OFFLINE_ACTION_QUEUE_STORAGE_KEY), null);
});

test('enqueueOfflineAction deduplicates by id and prevents duplicate approve-ledger for same reversal', () => {
  let q = enqueueOfflineAction([], WEIGH_ACTION);
  q = enqueueOfflineAction(q, WEIGH_ACTION);
  assert.equal(q.length, 1);

  q = enqueueOfflineAction(q, LEDGER_ACTION);
  q = enqueueOfflineAction(q, {
    ...LEDGER_ACTION,
    id: 'CMD-LEDGER-DUPLICATE',
  });
  assert.equal(q.length, 2);
});

test('replayOfflineQueue replays active tenant actions in FIFO order and preserves other tenants and transient failures', async () => {
  const executedOrder: string[] = [];
  const summary = await replayOfflineQueue({
    queue: [WEIGH_ACTION, OTHER_TENANT_ACTION, LEDGER_ACTION],
    tenantId: 'TEN-MUN',
    executeAction: async (action) => {
      executedOrder.push(action.id);
      if (action.type === 'approve-ledger') {
        return { status: 'retry', errorMessage: 'Failed to fetch' };
      }
      return { status: 'ok' };
    },
  });

  assert.deepEqual(executedOrder, ['CMD-WEIGH-1', 'CMD-LEDGER-1']);
  assert.equal(summary.replayedActions.length, 1);
  assert.equal(summary.retriedActions.length, 1);
  assert.equal(summary.droppedActions.length, 0);
  // Remaining queue keeps OTHER_TENANT_ACTION + retried LEDGER_ACTION
  assert.deepEqual(
    summary.remainingQueue.map((a) => a.id),
    ['CMD-WEIGH-OTHER', 'CMD-LEDGER-1']
  );
});

test('classifyReplayErrorStatus retries network/5xx errors and drops 4xx guardrail rejections', () => {
  assert.equal(classifyReplayErrorStatus('TypeError: Failed to fetch'), 'retry');
  assert.equal(classifyReplayErrorStatus('HTTP 503 Service Unavailable'), 'retry');
  assert.equal(
    classifyReplayErrorStatus('Approver must be a different user than requester'),
    'drop'
  );
});

test('resolveNetworkStatusPresentation includes queued action count and replaying state', () => {
  const offlineQueued = resolveNetworkStatusPresentation({
    isOnline: false,
    recentlyReconnected: false,
    dismissedOfflineToast: false,
    queuedCount: 2,
  });
  assert.equal(offlineQueued.shortLabel, 'Offline · 2 queued');
  assert.match(offlineQueued.toast?.title ?? '', /2 actions queued/);

  const replaying = resolveNetworkStatusPresentation({
    isOnline: true,
    recentlyReconnected: true,
    dismissedOfflineToast: false,
    queuedCount: 2,
    replayingQueue: true,
  });
  assert.equal(replaying.shortLabel, 'Syncing 2…');
  assert.match(replaying.toast?.title ?? '', /replaying queued actions/i);
});

/* ============================================================================
 * IndexedDB Persistence Adapter Unit Tests (Zero-Dependency In-Memory IDB Mock)
 * ============================================================================ */

interface FakeStoreData {
  keyPath: string;
  indexes: Set<string>;
  rows: Map<string, unknown>;
}

function createFakeIndexedDbFactory(options?: { failOpen?: boolean }): {
  factory: IDBFactory;
  databases: Map<string, { version: number; stores: Map<string, FakeStoreData> }>;
} {
  const databases = new Map<string, { version: number; stores: Map<string, FakeStoreData> }>();

  const makeDomStringList = (names: () => Iterable<string>): DOMStringList => {
    const list = {
      get length() {
        return [...names()].length;
      },
      contains(name: string) {
        return [...names()].includes(name);
      },
      item(index: number) {
        return [...names()][index] ?? null;
      },
      [Symbol.iterator]() {
        return [...names()][Symbol.iterator]();
      },
    };
    return list as unknown as DOMStringList;
  };

  const createRequest = <T>(): IDBRequest<T> => {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    return req as unknown as IDBRequest<T>;
  };

  const factory = {
    open(name: string, version = 1): IDBOpenDBRequest {
      const openReq = createRequest<IDBDatabase>() as unknown as IDBOpenDBRequest & {
        transaction: IDBTransaction | null;
      };
      openReq.onupgradeneeded = null;
      openReq.onblocked = null;
      openReq.transaction = null;

      queueMicrotask(() => {
        if (options?.failOpen) {
          (openReq as unknown as { error: Error }).error = new Error('IDB blocked in private mode');
          openReq.onerror?.(new Event('error'));
          return;
        }

        let dbEntry = databases.get(name);
        const needsUpgrade = !dbEntry || dbEntry.version < version;
        if (!dbEntry) {
          dbEntry = { version, stores: new Map() };
          databases.set(name, dbEntry);
        } else if (needsUpgrade) {
          dbEntry.version = version;
        }

        const makeObjectStore = (storeData: FakeStoreData, scheduleComplete: () => void): IDBObjectStore => {
          return {
            indexNames: makeDomStringList(() => storeData.indexes.values()),
            createIndex(indexName: string) {
              storeData.indexes.add(indexName);
              return {} as IDBIndex;
            },
            getAll() {
              const req = createRequest<unknown[]>();
              queueMicrotask(() => {
                (req as unknown as { result: unknown[] }).result = [...storeData.rows.values()].map(
                  (v) => structuredClone(v)
                );
                req.onsuccess?.(new Event('success'));
                scheduleComplete();
              });
              return req;
            },
            put(value: Record<string, unknown>) {
              const key = String(value[storeData.keyPath]);
              storeData.rows.set(key, structuredClone(value));
              const req = createRequest<IDBValidKey>();
              queueMicrotask(() => {
                (req as unknown as { result: IDBValidKey }).result = key;
                req.onsuccess?.(new Event('success'));
                scheduleComplete();
              });
              return req;
            },
            delete(key: IDBValidKey) {
              storeData.rows.delete(String(key));
              const req = createRequest<undefined>();
              queueMicrotask(() => {
                req.onsuccess?.(new Event('success'));
                scheduleComplete();
              });
              return req;
            },
            clear() {
              storeData.rows.clear();
              const req = createRequest<undefined>();
              queueMicrotask(() => {
                req.onsuccess?.(new Event('success'));
                scheduleComplete();
              });
              return req;
            },
          } as unknown as IDBObjectStore;
        };

        const db = {
          name,
          version: dbEntry.version,
          objectStoreNames: makeDomStringList(() => dbEntry!.stores.keys()),
          onversionchange: null,
          createObjectStore(storeName: string, opts?: IDBObjectStoreParameters) {
            const storeData: FakeStoreData = {
              keyPath: typeof opts?.keyPath === 'string' ? opts.keyPath : 'id',
              indexes: new Set(),
              rows: new Map(),
            };
            dbEntry!.stores.set(storeName, storeData);
            return makeObjectStore(storeData, () => undefined);
          },
          transaction(storeName: string) {
            let completeScheduled = false;
            const tx: Record<string, unknown> = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore(targetName: string) {
                const storeData = dbEntry!.stores.get(targetName);
                if (!storeData) throw new Error(`Missing object store ${targetName}`);
                return makeObjectStore(storeData, () => {
                  if (!completeScheduled) {
                    completeScheduled = true;
                    queueMicrotask(() => {
                      (tx.oncomplete as ((ev: Event) => void) | null)?.(new Event('complete'));
                    });
                  }
                });
              },
            };
            // Ensure empty transactions (e.g. clear with 0 puts) still complete
            queueMicrotask(() => {
              if (!completeScheduled) {
                completeScheduled = true;
                queueMicrotask(() => {
                  (tx.oncomplete as ((ev: Event) => void) | null)?.(new Event('complete'));
                });
              }
            });
            return tx as unknown as IDBTransaction;
          },
          close() {
            // no-op for in-memory mock
          },
        } as unknown as IDBDatabase;

        (openReq as unknown as { result: IDBDatabase }).result = db;
        if (needsUpgrade && openReq.onupgradeneeded) {
          openReq.onupgradeneeded(new Event('upgradeneeded') as IDBVersionChangeEvent);
        }
        openReq.onsuccess?.(new Event('success'));
      });

      return openReq;
    },
  } as unknown as IDBFactory;

  return { factory, databases };
}

test('IndexedDB offline queue persists actions across separate sessions in FIFO order and deletes resolved IDs', async () => {
  const { factory, databases } = createFakeIndexedDbFactory();
  const legacyStorage = createMemoryStorage();

  // Session 1: write actions out of chronological order
  const session1 = createPersistentOfflineQueueAdapter({
    indexedDB: factory,
    legacyStorage,
  });
  const initial = await session1.loadAndMigrate();
  assert.equal(initial.engine, 'indexeddb');
  assert.equal(initial.actions.length, 0);

  // Verify schema object store and secondary indexes were provisioned
  const store = databases.get(OFFLINE_QUEUE_IDB_NAME)?.stores.get(OFFLINE_QUEUE_IDB_STORE);
  assert.ok(store, 'Expected action_queue object store to exist');
  assert.equal(store.indexes.has(OFFLINE_QUEUE_IDB_CREATED_AT_INDEX), true);
  assert.equal(store.indexes.has(OFFLINE_QUEUE_IDB_TENANT_INDEX), true);

  assert.equal(await session1.putAction(LEDGER_ACTION), 'indexeddb');
  assert.equal(await session1.putAction(WEIGH_ACTION), 'indexeddb');
  assert.equal(await session1.putAction(OTHER_TENANT_ACTION), 'indexeddb');
  // Inject a corrupted row directly into IndexedDB to ensure safe filtering on reload
  store.rows.set('CORRUPT-ROW', { id: 'CORRUPT-ROW', type: 'invalid-type' });
  session1.close();

  // Session 2 (new adapter simulating browser restart / long-lived session):
  const session2 = createPersistentOfflineQueueAdapter({
    indexedDB: factory,
    legacyStorage,
  });
  const restored = await session2.loadAndMigrate();
  assert.equal(restored.engine, 'indexeddb');
  assert.equal(restored.migratedCount, 0);
  // Strict FIFO order by createdAt: WEIGH (08:00) -> LEDGER (08:02) -> OTHER (08:03)
  assert.deepEqual(
    restored.actions.map((a) => a.id),
    ['CMD-WEIGH-1', 'CMD-LEDGER-1', 'CMD-WEIGH-OTHER']
  );

  // Delete resolved actions for active tenant without touching other tenant
  assert.equal(await session2.deleteByIds(['CMD-WEIGH-1', 'CMD-LEDGER-1']), 'indexeddb');
  session2.close();

  // Session 3 confirms deletion persisted durably
  const session3 = createPersistentOfflineQueueAdapter({
    indexedDB: factory,
    legacyStorage,
  });
  const afterDelete = await session3.loadAndMigrate();
  assert.deepEqual(
    afterDelete.actions.map((a) => a.id),
    ['CMD-WEIGH-OTHER']
  );

  // Clear wipes remaining rows
  assert.equal(await session3.clear(), 'indexeddb');
  const afterClear = await session3.loadAndMigrate();
  assert.equal(afterClear.actions.length, 0);
  session3.close();
});

test('IndexedDB adapter automatically migrates legacy localStorage actions and clears legacy key', async () => {
  const { factory } = createFakeIndexedDbFactory();
  const legacyStorage = createMemoryStorage();

  // Seed legacy localStorage queue
  persistOfflineQueue(legacyStorage, [WEIGH_ACTION, LEDGER_ACTION]);
  assert.ok(legacyStorage.getItem(OFFLINE_ACTION_QUEUE_STORAGE_KEY));

  // Pre-seed IndexedDB with duplicate WEIGH_ACTION + OTHER_TENANT_ACTION
  const seedAdapter = createPersistentOfflineQueueAdapter({
    indexedDB: factory,
    legacyStorage: null,
  });
  await seedAdapter.loadAndMigrate();
  await seedAdapter.replaceAll([OTHER_TENANT_ACTION, WEIGH_ACTION]);
  seedAdapter.close();

  // Now open adapter with both IndexedDB and legacy localStorage
  const adapter = createPersistentOfflineQueueAdapter({
    indexedDB: factory,
    legacyStorage,
  });
  const result = await adapter.loadAndMigrate();
  assert.equal(result.engine, 'indexeddb');
  assert.ok(result.migratedCount >= 1);
  assert.deepEqual(
    result.actions.map((a) => a.id),
    ['CMD-WEIGH-1', 'CMD-LEDGER-1', 'CMD-WEIGH-OTHER']
  );
  // Legacy localStorage key is cleared after migration
  assert.equal(legacyStorage.getItem(OFFLINE_ACTION_QUEUE_STORAGE_KEY), null);
  adapter.close();

  // Fresh session with empty localStorage still reads all 3 migrated items from IndexedDB
  const nextSession = createPersistentOfflineQueueAdapter({
    indexedDB: factory,
    legacyStorage,
  });
  const reloaded = await nextSession.loadAndMigrate();
  assert.equal(reloaded.engine, 'indexeddb');
  assert.deepEqual(
    reloaded.actions.map((a) => a.id),
    ['CMD-WEIGH-1', 'CMD-LEDGER-1', 'CMD-WEIGH-OTHER']
  );
  nextSession.close();
});

test('IndexedDB adapter falls back cleanly to localStorage or memory when IndexedDB fails or is absent', async () => {
  const { factory: failingFactory } = createFakeIndexedDbFactory({ failOpen: true });
  const fallbackStorage = createMemoryStorage();

  const adapter = createPersistentOfflineQueueAdapter({
    indexedDB: failingFactory,
    legacyStorage: fallbackStorage,
  });

  const hydrated = await adapter.loadAndMigrate();
  assert.equal(hydrated.engine, 'localstorage');
  assert.equal(await adapter.putAction(WEIGH_ACTION), 'localstorage');
  assert.equal(await adapter.putAction(LEDGER_ACTION), 'localstorage');
  assert.equal(readOfflineQueue(fallbackStorage).length, 2);

  assert.equal(await adapter.deleteByIds(['CMD-WEIGH-1']), 'localstorage');
  assert.deepEqual(
    readOfflineQueue(fallbackStorage).map((a) => a.id),
    ['CMD-LEDGER-1']
  );

  // When both IndexedDB and localStorage are null, falls back to memory without throwing
  const memoryOnly = createPersistentOfflineQueueAdapter({
    indexedDB: null,
    legacyStorage: null,
  });
  assert.equal((await memoryOnly.loadAndMigrate()).engine, 'memory');
  assert.equal(await memoryOnly.putAction(WEIGH_ACTION), 'memory');
  assert.deepEqual(
    (await memoryOnly.loadAndMigrate()).actions.map((a) => a.id),
    ['CMD-WEIGH-1']
  );
});

test('sortQueuedActionsFifo and mergeOfflineActionLists preserve deterministic FIFO ordering and deduplication', () => {
  const merged = mergeOfflineActionLists(
    [OTHER_TENANT_ACTION, LEDGER_ACTION],
    [WEIGH_ACTION, { ...LEDGER_ACTION, id: 'CMD-LEDGER-DUP' }]
  );
  assert.deepEqual(
    merged.map((a) => a.id),
    ['CMD-WEIGH-1', 'CMD-LEDGER-1', 'CMD-WEIGH-OTHER']
  );
  assert.deepEqual(
    sortQueuedActionsFifo([OTHER_TENANT_ACTION, WEIGH_ACTION]).map((a) => a.id),
    ['CMD-WEIGH-1', 'CMD-WEIGH-OTHER']
  );
});

