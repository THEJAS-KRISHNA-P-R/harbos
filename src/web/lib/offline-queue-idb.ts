import type { StorageLike } from '@web/lib/session-storage.ts';
import {
  OFFLINE_ACTION_QUEUE_STORAGE_KEY,
  enqueueOfflineAction,
  isValidQueuedOfflineAction,
  persistOfflineQueue,
  readOfflineQueue,
  type QueuedOfflineAction,
} from '@web/lib/offline-queue.ts';

export const OFFLINE_QUEUE_IDB_NAME = 'harbouros_offline_db';
export const OFFLINE_QUEUE_IDB_VERSION = 1;
export const OFFLINE_QUEUE_IDB_STORE = 'action_queue';
export const OFFLINE_QUEUE_IDB_CREATED_AT_INDEX = 'by_created_at';
export const OFFLINE_QUEUE_IDB_TENANT_INDEX = 'by_tenant_id';

export type OfflineQueueStorageEngine = 'indexeddb' | 'localstorage' | 'memory';

export interface OfflineQueueHydrationResult {
  actions: ReadonlyArray<QueuedOfflineAction>;
  engine: OfflineQueueStorageEngine;
  migratedCount: number;
}

export interface OfflineQueuePersistenceAdapter {
  loadAndMigrate(): Promise<OfflineQueueHydrationResult>;
  putAction(action: QueuedOfflineAction): Promise<OfflineQueueStorageEngine>;
  replaceAll(actions: ReadonlyArray<QueuedOfflineAction>): Promise<OfflineQueueStorageEngine>;
  deleteByIds(ids: ReadonlyArray<string>): Promise<OfflineQueueStorageEngine>;
  clear(): Promise<OfflineQueueStorageEngine>;
  close(): void;
}

/**
 * Deterministic FIFO ordering across long-lived sessions and IndexedDB restarts.
 * ISO-8601 timestamps sort lexicographically; `id` breaks ties deterministically.
 */
export function sortQueuedActionsFifo(
  actions: ReadonlyArray<QueuedOfflineAction>
): ReadonlyArray<QueuedOfflineAction> {
  return [...actions].sort((a, b) => {
    const timeCmp = a.createdAt.localeCompare(b.createdAt);
    if (timeCmp !== 0) return timeCmp;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Merges two sets of offline actions using the same deduplication rules as
 * `enqueueOfflineAction`, then sorts deterministically in FIFO order.
 */
export function mergeOfflineActionLists(
  base: ReadonlyArray<QueuedOfflineAction>,
  incoming: ReadonlyArray<QueuedOfflineAction>
): ReadonlyArray<QueuedOfflineAction> {
  let merged: ReadonlyArray<QueuedOfflineAction> = [];
  for (const item of base) {
    merged = enqueueOfflineAction(merged, item);
  }
  for (const item of incoming) {
    merged = enqueueOfflineAction(merged, item);
  }
  return sortQueuedActionsFifo(merged);
}

export function getBrowserIndexedDb(): IDBFactory | null {
  try {
    if (typeof window !== 'undefined' && 'indexedDB' in window && window.indexedDB) {
      return window.indexedDB;
    }
    if (typeof globalThis !== 'undefined' && 'indexedDB' in globalThis && globalThis.indexedDB) {
      return globalThis.indexedDB;
    }
    return null;
  } catch {
    return null;
  }
}

function idbRequestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function idbTransactionToPromise(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function openOfflineQueueDatabase(
  idbFactory: IDBFactory,
  dbName: string,
  onVersionChange: () => void
): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = idbFactory.open(dbName, OFFLINE_QUEUE_IDB_VERSION);
    } catch (err) {
      reject(err instanceof Error ? err : new Error('Failed to open IndexedDB'));
      return;
    }

    request.onupgradeneeded = () => {
      const db = request.result;
      let store: IDBObjectStore;
      if (!db.objectStoreNames.contains(OFFLINE_QUEUE_IDB_STORE)) {
        store = db.createObjectStore(OFFLINE_QUEUE_IDB_STORE, { keyPath: 'id' });
      } else {
        const upgradeTx = request.transaction;
        if (!upgradeTx) return;
        store = upgradeTx.objectStore(OFFLINE_QUEUE_IDB_STORE);
      }

      if (!store.indexNames.contains(OFFLINE_QUEUE_IDB_CREATED_AT_INDEX)) {
        store.createIndex(OFFLINE_QUEUE_IDB_CREATED_AT_INDEX, 'createdAt', { unique: false });
      }
      if (!store.indexNames.contains(OFFLINE_QUEUE_IDB_TENANT_INDEX)) {
        store.createIndex(OFFLINE_QUEUE_IDB_TENANT_INDEX, 'tenantId', { unique: false });
      }
    };

    request.onblocked = () => {
      reject(new Error('IndexedDB open blocked by another active session'));
    };

    request.onerror = () => {
      reject(request.error ?? new Error('IndexedDB open error'));
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        try {
          db.close();
        } catch (err) {
          void err;
        }
        onVersionChange();
      };
      resolve(db);
    };
  });
}

export interface CreateOfflineQueueAdapterOptions {
  indexedDB?: IDBFactory | null;
  legacyStorage?: StorageLike | null;
  dbName?: string;
}

/**
 * Creates a persistent IndexedDB-backed offline action queue adapter with:
 * - Atomic object-store transactions (`harbouros_offline_db` / `action_queue`)
 * - Automatic one-time migration from legacy `localStorage` records
 * - Serialized write queue to eliminate concurrent overwrite races
 * - Graceful fallback to `localStorage` or in-memory when IndexedDB is unavailable
 */
export function createPersistentOfflineQueueAdapter(
  options: CreateOfflineQueueAdapterOptions = {}
): OfflineQueuePersistenceAdapter {
  const idbFactory =
    options.indexedDB !== undefined ? options.indexedDB : getBrowserIndexedDb();
  const legacyStorage = options.legacyStorage ?? null;
  const dbName = options.dbName ?? OFFLINE_QUEUE_IDB_NAME;

  let dbPromise: Promise<IDBDatabase> | null = null;
  let idbUnavailable = !idbFactory;
  let memoryFallback: ReadonlyArray<QueuedOfflineAction> = [];
  let writeChain: Promise<void> = Promise.resolve();

  const resetDbHandle = (): void => {
    dbPromise = null;
  };

  const getDatabase = async (): Promise<IDBDatabase | null> => {
    if (idbUnavailable || !idbFactory) return null;
    if (!dbPromise) {
      dbPromise = openOfflineQueueDatabase(idbFactory, dbName, resetDbHandle).catch((err) => {
        dbPromise = null;
        idbUnavailable = true;
        throw err;
      });
    }
    try {
      return await dbPromise;
    } catch {
      return null;
    }
  };

  const readAllFromIdb = async (db: IDBDatabase): Promise<ReadonlyArray<QueuedOfflineAction>> => {
    const tx = db.transaction(OFFLINE_QUEUE_IDB_STORE, 'readonly');
    const txDone = idbTransactionToPromise(tx);
    const store = tx.objectStore(OFFLINE_QUEUE_IDB_STORE);
    const rawRows = await idbRequestToPromise<unknown[]>(store.getAll());
    await txDone;
    const valid = Array.isArray(rawRows) ? rawRows.filter(isValidQueuedOfflineAction) : [];
    return sortQueuedActionsFifo(valid);
  };

  const writeAllToIdb = async (
    db: IDBDatabase,
    actions: ReadonlyArray<QueuedOfflineAction>
  ): Promise<void> => {
    const tx = db.transaction(OFFLINE_QUEUE_IDB_STORE, 'readwrite');
    const txDone = idbTransactionToPromise(tx);
    const store = tx.objectStore(OFFLINE_QUEUE_IDB_STORE);
    store.clear();
    for (const action of sortQueuedActionsFifo(actions)) {
      store.put(action);
    }
    await txDone;
  };

  const putSingleToIdb = async (
    db: IDBDatabase,
    action: QueuedOfflineAction
  ): Promise<void> => {
    const tx = db.transaction(OFFLINE_QUEUE_IDB_STORE, 'readwrite');
    const txDone = idbTransactionToPromise(tx);
    const store = tx.objectStore(OFFLINE_QUEUE_IDB_STORE);
    store.put(action);
    await txDone;
  };

  const deleteIdsFromIdb = async (
    db: IDBDatabase,
    ids: ReadonlyArray<string>
  ): Promise<void> => {
    if (ids.length === 0) return;
    const tx = db.transaction(OFFLINE_QUEUE_IDB_STORE, 'readwrite');
    const txDone = idbTransactionToPromise(tx);
    const store = tx.objectStore(OFFLINE_QUEUE_IDB_STORE);
    for (const id of ids) {
      store.delete(id);
    }
    await txDone;
  };

  const persistToFallback = (
    actions: ReadonlyArray<QueuedOfflineAction>
  ): OfflineQueueStorageEngine => {
    const ordered = sortQueuedActionsFifo(actions);
    memoryFallback = ordered;
    if (legacyStorage && persistOfflineQueue(legacyStorage, ordered)) {
      return 'localstorage';
    }
    return 'memory';
  };

  const enqueueSerializedWrite = <T>(task: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(task, task);
    writeChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  return {
    async loadAndMigrate(): Promise<OfflineQueueHydrationResult> {
      return enqueueSerializedWrite(async () => {
        const legacyActions = readOfflineQueue(legacyStorage);
        const db = await getDatabase();
        if (db) {
          try {
            const idbActions = await readAllFromIdb(db);
            if (legacyActions.length > 0) {
              const merged = mergeOfflineActionLists(idbActions, legacyActions);
              const migratedCount = merged.length - idbActions.length;
              await writeAllToIdb(db, merged);
              try {
                legacyStorage?.removeItem(OFFLINE_ACTION_QUEUE_STORAGE_KEY);
              } catch (err) {
                void err;
              }
              memoryFallback = merged;
              return {
                actions: merged,
                engine: 'indexeddb',
                migratedCount: Math.max(migratedCount, legacyActions.length),
              };
            }
            memoryFallback = idbActions;
            return {
              actions: idbActions,
              engine: 'indexeddb',
              migratedCount: 0,
            };
          } catch {
            idbUnavailable = true;
            resetDbHandle();
          }
        }

        if (legacyStorage) {
          const ordered = sortQueuedActionsFifo(legacyActions);
          memoryFallback = ordered;
          return {
            actions: ordered,
            engine: 'localstorage',
            migratedCount: 0,
          };
        }

        return {
          actions: memoryFallback,
          engine: 'memory',
          migratedCount: 0,
        };
      });
    },

    async putAction(action: QueuedOfflineAction): Promise<OfflineQueueStorageEngine> {
      return enqueueSerializedWrite(async () => {
        if (!isValidQueuedOfflineAction(action)) {
          return idbUnavailable ? (legacyStorage ? 'localstorage' : 'memory') : 'indexeddb';
        }
        const nextSnapshot = mergeOfflineActionLists(memoryFallback, [action]);
        const db = await getDatabase();
        if (db) {
          try {
            await putSingleToIdb(db, action);
            memoryFallback = nextSnapshot;
            return 'indexeddb';
          } catch {
            idbUnavailable = true;
            resetDbHandle();
          }
        }
        return persistToFallback(nextSnapshot);
      });
    },

    async replaceAll(
      actions: ReadonlyArray<QueuedOfflineAction>
    ): Promise<OfflineQueueStorageEngine> {
      return enqueueSerializedWrite(async () => {
        const valid = sortQueuedActionsFifo(actions.filter(isValidQueuedOfflineAction));
        const db = await getDatabase();
        if (db) {
          try {
            await writeAllToIdb(db, valid);
            memoryFallback = valid;
            return 'indexeddb';
          } catch {
            idbUnavailable = true;
            resetDbHandle();
          }
        }
        return persistToFallback(valid);
      });
    },

    async deleteByIds(ids: ReadonlyArray<string>): Promise<OfflineQueueStorageEngine> {
      return enqueueSerializedWrite(async () => {
        const idSet = new Set(ids);
        const remaining = memoryFallback.filter((item) => !idSet.has(item.id));
        const db = await getDatabase();
        if (db) {
          try {
            await deleteIdsFromIdb(db, ids);
            memoryFallback = remaining;
            return 'indexeddb';
          } catch {
            idbUnavailable = true;
            resetDbHandle();
          }
        }
        return persistToFallback(remaining);
      });
    },

    async clear(): Promise<OfflineQueueStorageEngine> {
      return enqueueSerializedWrite(async () => {
        const db = await getDatabase();
        if (db) {
          try {
            await writeAllToIdb(db, []);
            memoryFallback = [];
            return 'indexeddb';
          } catch {
            idbUnavailable = true;
            resetDbHandle();
          }
        }
        return persistToFallback([]);
      });
    },

    close(): void {
      const current = dbPromise;
      dbPromise = null;
      if (current) {
        void current
          .then((db) => {
            try {
              db.close();
            } catch (err) {
              void err;
            }
          })
          .catch(() => undefined);
      }
    },
  };
}
