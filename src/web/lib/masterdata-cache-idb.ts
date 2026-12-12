import type { Role } from '@shared/contracts/rbac.ts';
import type { BootstrapData, SessionUser } from '@web/lib/api.ts';
import { getBrowserIndexedDb } from '@web/lib/offline-queue-idb.ts';

export const MASTERDATA_CACHE_IDB_NAME = 'harbouros_masterdata_cache_db';
export const MASTERDATA_CACHE_IDB_VERSION = 1;
export const MASTERDATA_CACHE_IDB_STORE = 'snapshots';
export const MASTERDATA_CACHE_LATEST_KEY = '__latest__';
export const DEFAULT_STALENESS_THRESHOLD_MINUTES = 15;

export interface CachedMasterdataSnapshot {
  readonly cacheKey: string;
  readonly tenantId: string;
  readonly role: Role;
  readonly user: SessionUser;
  readonly versionStamp: string;
  readonly cachedAtIso: string;
  readonly counts: {
    readonly vessels: number;
    readonly species: number;
    readonly buyers: number;
    readonly openLots: number;
  };
  readonly snapshot: BootstrapData;
}

export interface MasterdataStalenessStatus {
  readonly showBanner: boolean;
  readonly severity: 'fresh' | 'stale' | 'offline';
  readonly ageMinutes: number;
  readonly isStale: boolean;
  readonly summary: string;
}

export interface MasterdataCacheAdapter {
  saveSnapshot(input: {
    user: SessionUser;
    snapshot: BootstrapData;
    versionStamp?: string | undefined;
    cachedAtIso?: string | undefined;
  }): Promise<CachedMasterdataSnapshot>;
  loadLatestSnapshot(): Promise<CachedMasterdataSnapshot | null>;
  loadSnapshotForRole(
    tenantId: string,
    role: Role
  ): Promise<CachedMasterdataSnapshot | null>;
  clear(): Promise<void>;
  close(): void;
}

export function buildMasterdataRoleKey(tenantId: string, role: Role): string {
  return `${tenantId}::${role}`;
}

export function extractCachedMasterdataCounts(snapshot: BootstrapData): {
  vessels: number;
  species: number;
  buyers: number;
  openLots: number;
} {
  const openStatuses = new Set([
    'WEIGHED_PENDING_INSPECTION',
    'OPEN_FOR_AUCTION',
    'PARTIALLY_SOLD',
    'WEIGHED_LOCKED',
    'INSPECTED',
    'IN_AUCTION',
  ]);
  const openLots = snapshot.lots.filter((l) => openStatuses.has(l.status)).length;
  return {
    vessels: snapshot.vessels.length,
    species: snapshot.species.length,
    buyers: snapshot.buyers.length,
    openLots,
  };
}

export function computeMasterdataStaleness(params: {
  cachedAtIso: string | null | undefined;
  versionStamp: string | null | undefined;
  isOnline: boolean;
  servingFromCache: boolean;
  nowMs?: number | undefined;
  thresholdMinutes?: number | undefined;
}): MasterdataStalenessStatus {
  const nowMs = params.nowMs ?? Date.now();
  const threshold = params.thresholdMinutes ?? DEFAULT_STALENESS_THRESHOLD_MINUTES;
  const parsedMs = params.cachedAtIso ? Date.parse(params.cachedAtIso) : Number.NaN;
  const ageMinutes = Number.isFinite(parsedMs)
    ? Math.max(0, Math.floor((nowMs - parsedMs) / 60_000))
    : 0;
  const isStale = Number.isFinite(parsedMs) && ageMinutes >= threshold;
  const ageText =
    ageMinutes < 1
      ? 'cached just now'
      : ageMinutes === 1
        ? 'cached 1 min ago'
        : `cached ${ageMinutes} mins ago`;
  const verText = params.versionStamp ? ` · ${params.versionStamp}` : '';

  if (!params.isOnline) {
    return {
      showBanner: true,
      severity: 'offline',
      ageMinutes,
      isStale,
      summary: `Offline mode — serving IndexedDB masterdata snapshot (${ageText}${verText}). Weighing actions queue locally until reconnected.`,
    };
  }
  if (params.servingFromCache || isStale) {
    return {
      showBanner: true,
      severity: 'stale',
      ageMinutes,
      isStale: true,
      summary: `Masterdata snapshot may be stale (${ageText}${verText}). Refresh to sync the latest vessels, species, buyers, and open lots.`,
    };
  }
  return {
    showBanner: false,
    severity: 'fresh',
    ageMinutes,
    isStale: false,
    summary: `Live masterdata synced (${ageText}${verText}).`,
  };
}

function isValidCachedSnapshot(raw: unknown): raw is CachedMasterdataSnapshot {
  if (!raw || typeof raw !== 'object') return false;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.cacheKey !== 'string' ||
    typeof rec.tenantId !== 'string' ||
    typeof rec.role !== 'string' ||
    typeof rec.versionStamp !== 'string' ||
    typeof rec.cachedAtIso !== 'string'
  ) {
    return false;
  }
  const user = rec.user as Record<string, unknown> | undefined;
  const snapshot = rec.snapshot as Record<string, unknown> | undefined;
  if (!user || typeof user.userId !== 'string' || typeof user.role !== 'string') {
    return false;
  }
  if (
    !snapshot ||
    !Array.isArray(snapshot.vessels) ||
    !Array.isArray(snapshot.species) ||
    !Array.isArray(snapshot.buyers) ||
    !Array.isArray(snapshot.lots)
  ) {
    return false;
  }
  return true;
}

function idbReq<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function idbTx(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function openMasterdataDb(
  idbFactory: IDBFactory,
  dbName: string,
  onReset: () => void
): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = idbFactory.open(dbName, MASTERDATA_CACHE_IDB_VERSION);
    } catch (err) {
      reject(err instanceof Error ? err : new Error('Failed to open masterdata IndexedDB'));
      return;
    }

    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(MASTERDATA_CACHE_IDB_STORE)) {
        db.createObjectStore(MASTERDATA_CACHE_IDB_STORE, { keyPath: 'cacheKey' });
      }
    };
    req.onblocked = () => reject(new Error('Masterdata IndexedDB open blocked'));
    req.onerror = () => reject(req.error ?? new Error('Masterdata IndexedDB open error'));
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        try {
          db.close();
        } catch (err) {
          void err;
        }
        onReset();
      };
      resolve(db);
    };
  });
}

export function createMasterdataCacheAdapter(options?: {
  indexedDB?: IDBFactory | null;
  dbName?: string;
}): MasterdataCacheAdapter {
  const idbFactory =
    options?.indexedDB !== undefined ? options.indexedDB : getBrowserIndexedDb();
  const dbName = options?.dbName ?? MASTERDATA_CACHE_IDB_NAME;

  let dbPromise: Promise<IDBDatabase> | null = null;
  let idbUnavailable = !idbFactory;
  const memoryStore = new Map<string, CachedMasterdataSnapshot>();

  const resetDb = () => {
    dbPromise = null;
  };

  const getDb = async (): Promise<IDBDatabase | null> => {
    if (idbUnavailable || !idbFactory) return null;
    if (!dbPromise) {
      dbPromise = openMasterdataDb(idbFactory, dbName, resetDb).catch((err) => {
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

  return {
    async saveSnapshot(input): Promise<CachedMasterdataSnapshot> {
      const cachedAtIso =
        input.cachedAtIso ??
        input.snapshot.snapshotGeneratedAt ??
        new Date().toISOString();
      const versionStamp =
        input.versionStamp ??
        input.snapshot.masterdataVersion ??
        `local-${cachedAtIso.slice(0, 19)}`;
      const roleKey = buildMasterdataRoleKey(input.user.tenantId, input.user.role);
      const counts = extractCachedMasterdataCounts(input.snapshot);

      const roleRecord: CachedMasterdataSnapshot = {
        cacheKey: roleKey,
        tenantId: input.user.tenantId,
        role: input.user.role,
        user: input.user,
        versionStamp,
        cachedAtIso,
        counts,
        snapshot: input.snapshot,
      };
      const latestRecord: CachedMasterdataSnapshot = {
        ...roleRecord,
        cacheKey: MASTERDATA_CACHE_LATEST_KEY,
      };

      memoryStore.set(roleKey, roleRecord);
      memoryStore.set(MASTERDATA_CACHE_LATEST_KEY, latestRecord);

      const db = await getDb();
      if (db) {
        try {
          const tx = db.transaction(MASTERDATA_CACHE_IDB_STORE, 'readwrite');
          const done = idbTx(tx);
          const store = tx.objectStore(MASTERDATA_CACHE_IDB_STORE);
          store.put(roleRecord);
          store.put(latestRecord);
          await done;
        } catch {
          idbUnavailable = true;
          resetDb();
        }
      }
      return roleRecord;
    },

    async loadLatestSnapshot(): Promise<CachedMasterdataSnapshot | null> {
      const db = await getDb();
      if (db) {
        try {
          const tx = db.transaction(MASTERDATA_CACHE_IDB_STORE, 'readonly');
          const done = idbTx(tx);
          const store = tx.objectStore(MASTERDATA_CACHE_IDB_STORE);
          const raw = await idbReq<unknown>(store.get(MASTERDATA_CACHE_LATEST_KEY));
          await done;
          if (isValidCachedSnapshot(raw)) {
            memoryStore.set(MASTERDATA_CACHE_LATEST_KEY, raw);
            return raw;
          }
          return null;
        } catch {
          idbUnavailable = true;
          resetDb();
        }
      }
      return memoryStore.get(MASTERDATA_CACHE_LATEST_KEY) ?? null;
    },

    async loadSnapshotForRole(
      tenantId: string,
      role: Role
    ): Promise<CachedMasterdataSnapshot | null> {
      const key = buildMasterdataRoleKey(tenantId, role);
      const db = await getDb();
      if (db) {
        try {
          const tx = db.transaction(MASTERDATA_CACHE_IDB_STORE, 'readonly');
          const done = idbTx(tx);
          const store = tx.objectStore(MASTERDATA_CACHE_IDB_STORE);
          const raw = await idbReq<unknown>(store.get(key));
          await done;
          if (isValidCachedSnapshot(raw)) {
            memoryStore.set(key, raw);
            return raw;
          }
          return null;
        } catch {
          idbUnavailable = true;
          resetDb();
        }
      }
      return memoryStore.get(key) ?? null;
    },

    async clear(): Promise<void> {
      memoryStore.clear();
      const db = await getDb();
      if (db) {
        try {
          const tx = db.transaction(MASTERDATA_CACHE_IDB_STORE, 'readwrite');
          const done = idbTx(tx);
          tx.objectStore(MASTERDATA_CACHE_IDB_STORE).clear();
          await done;
        } catch {
          idbUnavailable = true;
          resetDb();
        }
      }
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
