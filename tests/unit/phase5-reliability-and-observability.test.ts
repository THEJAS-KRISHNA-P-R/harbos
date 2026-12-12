import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {
  MASTERDATA_CACHE_IDB_NAME,
  MASTERDATA_CACHE_IDB_STORE,
  buildMasterdataRoleKey,
  computeMasterdataStaleness,
  createMasterdataCacheAdapter,
  extractCachedMasterdataCounts,
} from '../../src/web/lib/masterdata-cache-idb.ts';
import type { BootstrapData, SessionUser } from '../../src/web/lib/api.ts';
import {
  SentryErrorReporter,
  createDefaultErrorReporter,
  parseSentryDsn,
} from '../../src/server/adapters/error-reporter-sentry.ts';
import { NoopErrorReporter } from '../../src/server/ports/error-reporter.ts';
import {
  formatPrometheusMetrics,
  recordHttpResponseStatus,
  recordLedgerVerifyOutcome,
} from '../../src/server/platform/observability.ts';

interface FakeStoreData {
  keyPath: string;
  rows: Map<string, unknown>;
}

function createFakeIdbFactory(): {
  factory: IDBFactory;
  databases: Map<string, { version: number; stores: Map<string, FakeStoreData> }>;
} {
  const databases = new Map<string, { version: number; stores: Map<string, FakeStoreData> }>();

  const makeDomStringList = (names: () => Iterable<string>): DOMStringList =>
    ({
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
    }) as unknown as DOMStringList;

  const createRequest = <T>(): IDBRequest<T> =>
    ({
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    }) as unknown as IDBRequest<T>;

  const factory = {
    open(name: string, version = 1): IDBOpenDBRequest {
      const openReq = createRequest<IDBDatabase>() as unknown as IDBOpenDBRequest;
      openReq.onupgradeneeded = null;
      openReq.onblocked = null;

      queueMicrotask(() => {
        let dbEntry = databases.get(name);
        const needsUpgrade = !dbEntry || dbEntry.version < version;
        if (!dbEntry) {
          dbEntry = { version, stores: new Map() };
          databases.set(name, dbEntry);
        } else if (needsUpgrade) {
          dbEntry.version = version;
        }

        const makeStore = (storeData: FakeStoreData, scheduleComplete: () => void): IDBObjectStore =>
          ({
            get(key: IDBValidKey) {
              const req = createRequest<unknown>();
              queueMicrotask(() => {
                const raw = storeData.rows.get(String(key));
                (req as unknown as { result: unknown }).result =
                  raw !== undefined ? structuredClone(raw) : undefined;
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
            clear() {
              storeData.rows.clear();
              const req = createRequest<undefined>();
              queueMicrotask(() => {
                req.onsuccess?.(new Event('success'));
                scheduleComplete();
              });
              return req;
            },
          }) as unknown as IDBObjectStore;

        const db = {
          name,
          version: dbEntry.version,
          objectStoreNames: makeDomStringList(() => dbEntry!.stores.keys()),
          onversionchange: null,
          createObjectStore(storeName: string, opts?: IDBObjectStoreParameters) {
            const storeData: FakeStoreData = {
              keyPath: typeof opts?.keyPath === 'string' ? opts.keyPath : 'id',
              rows: new Map(),
            };
            dbEntry!.stores.set(storeName, storeData);
            return makeStore(storeData, () => undefined);
          },
          transaction() {
            let doneScheduled = false;
            const tx: Record<string, unknown> = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore(targetName: string) {
                const storeData = dbEntry!.stores.get(targetName);
                if (!storeData) throw new Error(`Missing object store ${targetName}`);
                return makeStore(storeData, () => {
                  if (!doneScheduled) {
                    doneScheduled = true;
                    queueMicrotask(() => {
                      (tx.oncomplete as ((ev: Event) => void) | null)?.(new Event('complete'));
                    });
                  }
                });
              },
            };
            queueMicrotask(() => {
              if (!doneScheduled) {
                doneScheduled = true;
                queueMicrotask(() => {
                  (tx.oncomplete as ((ev: Event) => void) | null)?.(new Event('complete'));
                });
              }
            });
            return tx as unknown as IDBTransaction;
          },
          close() {
            // no-op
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

function makeSampleBootstrap(version = 'mdv1-abcdef012345'): BootstrapData {
  const tenant = {
    tenant_id: 'TEN-MUN',
    slug: 'munambam',
    name_en: 'Munambam Harbour',
    name_ml: 'മുനമ്പം ഹാർബർ',
    centre_type: 'KERALA_HARBOUR' as const,
    floor_enforcement: 'WARN' as const,
    active_policy_id: 'POL-1',
  };
  return {
    tenant,
    allTenants: [tenant],
    policies: [],
    fishermen: [],
    vessels: [
      {
        vessel_id: 'VSL-1',
        registration_no: 'KL-07-MM-1001',
        vessel_name_en: 'St. Antony II',
        vessel_name_ml: 'സെന്റ് ആന്റണി II',
        owner_fisherman_id: 'FSH-1',
        has_active_society_loan: false,
        loan_coop_society_id: null,
        qr_token: 'QR-VSL-1',
      },
    ],
    licences: [],
    species: [
      {
        species_id: 'SPC-1',
        code: 'AYL',
        name_en: 'Indian Mackerel',
        name_ml: 'അയല',
        scientific_name: 'Rastrelliger kanagurta',
        floor_price_paise_per_kg: '22000',
        export_eligible: true,
      },
    ],
    buyers: [
      {
        buyer_id: 'BUY-1',
        buyer_name: 'Apex Marine Exports',
        paddle_no: 101,
        gstin: '32AABCA1234F1Z5',
        export_reg_no: 'MPEDA-001',
        escrow_balance_paise: '50000000',
        approved_credit_paise: '25000000',
        unsettled_payables_paise: '0',
        active_holds_paise: '0',
        receivable_account_id: 'ACC-BUY-1',
      },
    ],
    lots: [
      {
        lot_id: 'LOT-OPEN-1',
        lot_code: 'MUN-001',
        vessel_id: 'VSL-1',
        fisherman_id: 'FSH-1',
        species_id: 'SPC-1',
        sale_unit_type: 'BOX',
        total_boxes: 6,
        available_boxes: 6,
        net_grams: '150000',
        available_grams: '150000',
        core_temp_c: 1.8,
        inspection_grade: 'A_EXPORT',
        inspection_notes: 'Fresh',
        weight_source: 'BLE_SCALE',
        qr_signature: 'sig-1',
        status: 'OPEN_FOR_AUCTION',
        created_at: '2026-11-26T05:00:00.000Z',
      },
      {
        lot_id: 'LOT-CLOSED-2',
        lot_code: 'MUN-002',
        vessel_id: 'VSL-1',
        fisherman_id: 'FSH-1',
        species_id: 'SPC-1',
        sale_unit_type: 'BOX',
        total_boxes: 4,
        available_boxes: 0,
        net_grams: '100000',
        available_grams: '0',
        core_temp_c: 1.9,
        inspection_grade: 'A_DOMESTIC',
        inspection_notes: 'Fresh',
        weight_source: 'BLE_SCALE',
        qr_signature: 'sig-2',
        status: 'SOLD_COMPLETE',
        created_at: '2026-11-26T05:10:00.000Z',
      },
    ],
    floors: [],
    allocations: [],
    accounts: [],
    journals: [],
    entries: [],
    reversals: [],
    payoutBatches: [],
    outboxEvents: [],
    auditLogs: [],
    masterdataVersion: version,
    snapshotGeneratedAt: '2026-11-26T05:15:00.000Z',
    ledgerVerification: {
      verified: true,
      entryCount: 0,
      lastEntrySeq: '0',
      headHash: '0'.repeat(64),
    },
  };
}

const WEIGHER_USER: SessionUser = {
  userId: 'USR-WEIGH-01',
  tenantId: 'TEN-MUN',
  role: 'WEIGHING_OPERATOR',
  fullName: 'Sajeev K.',
  phoneE164: '+919447000001',
  entityRefId: null,
};

const BUYER_USER: SessionUser = {
  userId: 'USR-BUY-01',
  tenantId: 'TEN-MUN',
  role: 'WHOLESALE_BUYER',
  fullName: 'Ramesh Menon',
  phoneE164: '+919447000003',
  entityRefId: 'BUY-1',
};

test('IndexedDB masterdata cache stores role-scoped snapshots with version stamps across reloads', async () => {
  const { factory, databases } = createFakeIdbFactory();

  const adapter1 = createMasterdataCacheAdapter({ indexedDB: factory });
  const savedWeigher = await adapter1.saveSnapshot({
    user: WEIGHER_USER,
    snapshot: makeSampleBootstrap('mdv1-111122223333'),
    cachedAtIso: '2026-11-26T05:15:00.000Z',
  });
  assert.equal(savedWeigher.cacheKey, buildMasterdataRoleKey('TEN-MUN', 'WEIGHING_OPERATOR'));
  assert.equal(savedWeigher.versionStamp, 'mdv1-111122223333');
  assert.deepEqual(savedWeigher.counts, {
    vessels: 1,
    species: 1,
    buyers: 1,
    openLots: 1,
  });

  // Store a second role snapshot under the same tenant without overwriting WEIGHING_OPERATOR
  await adapter1.saveSnapshot({
    user: BUYER_USER,
    snapshot: makeSampleBootstrap('mdv1-444455556666'),
    cachedAtIso: '2026-11-26T05:20:00.000Z',
  });
  adapter1.close();

  assert.ok(databases.get(MASTERDATA_CACHE_IDB_NAME)?.stores.get(MASTERDATA_CACHE_IDB_STORE));

  // New adapter simulating full browser reload
  const adapter2 = createMasterdataCacheAdapter({ indexedDB: factory });
  const latest = await adapter2.loadLatestSnapshot();
  assert.equal(latest?.role, 'WHOLESALE_BUYER');
  assert.equal(latest?.versionStamp, 'mdv1-444455556666');

  const weigherRestored = await adapter2.loadSnapshotForRole('TEN-MUN', 'WEIGHING_OPERATOR');
  assert.equal(weigherRestored?.role, 'WEIGHING_OPERATOR');
  assert.equal(weigherRestored?.versionStamp, 'mdv1-111122223333');
  assert.equal(weigherRestored?.snapshot.vessels.length, 1);

  await adapter2.clear();
  assert.equal(await adapter2.loadLatestSnapshot(), null);
  assert.equal(await adapter2.loadSnapshotForRole('TEN-MUN', 'WEIGHING_OPERATOR'), null);
  adapter2.close();
});

test('computeMasterdataStaleness and extractCachedMasterdataCounts report fresh, stale, and offline states accurately', () => {
  const counts = extractCachedMasterdataCounts(makeSampleBootstrap());
  assert.deepEqual(counts, { vessels: 1, species: 1, buyers: 1, openLots: 1 });

  const baseMs = Date.parse('2026-11-26T05:15:00.000Z');

  const fresh = computeMasterdataStaleness({
    cachedAtIso: '2026-11-26T05:15:00.000Z',
    versionStamp: 'mdv1-abcdef012345',
    isOnline: true,
    servingFromCache: false,
    nowMs: baseMs + 5 * 60_000,
  });
  assert.equal(fresh.showBanner, false);
  assert.equal(fresh.severity, 'fresh');

  const stale = computeMasterdataStaleness({
    cachedAtIso: '2026-11-26T05:15:00.000Z',
    versionStamp: 'mdv1-abcdef012345',
    isOnline: true,
    servingFromCache: false,
    nowMs: baseMs + 20 * 60_000,
  });
  assert.equal(stale.showBanner, true);
  assert.equal(stale.severity, 'stale');
  assert.equal(stale.ageMinutes, 20);
  assert.match(stale.summary, /mdv1-abcdef012345/);

  const offline = computeMasterdataStaleness({
    cachedAtIso: '2026-11-26T05:15:00.000Z',
    versionStamp: 'mdv1-abcdef012345',
    isOnline: false,
    servingFromCache: true,
    nowMs: baseMs + 2 * 60_000,
  });
  assert.equal(offline.showBanner, true);
  assert.equal(offline.severity, 'offline');
  assert.match(offline.summary, /Offline mode/);
});

test('SentryErrorReporter is off by default, parses DSNs, posts redacted envelopes, and never throws on 500', async (t) => {
  // Default when SENTRY_DSN is empty -> NoopErrorReporter
  const defaultOff = createDefaultErrorReporter({ dsn: '' });
  assert.equal(defaultOff.enabled, false);
  assert.equal(defaultOff.provider, 'noop');
  assert.ok(defaultOff instanceof NoopErrorReporter);
  await defaultOff.captureException(new Error('should noop'));

  const parsed = parseSentryDsn('https://pub12345@o100.ingest.sentry.io/450999');
  assert.equal(parsed.publicKey, 'pub12345');
  assert.equal(parsed.projectId, '450999');
  assert.equal(parsed.envelopeUrl, 'https://o100.ingest.sentry.io/api/450999/envelope/');

  assert.throws(() => parseSentryDsn('https://no-key.sentry.io/123'), /missing public key/i);
  assert.throws(() => parseSentryDsn('https://pub@o1.ingest.sentry.io/notanumber'), /Invalid Sentry project ID/i);

  // Spin up local HTTP receiver to inspect real Sentry Envelope v7 wire payload
  let receivedPath = '';
  let receivedAuth = '';
  let receivedBody = '';
  let statusToReturn = 200;

  const stub = http.createServer((req, res) => {
    receivedPath = req.url ?? '';
    receivedAuth = String(req.headers['x-sentry-auth'] ?? '');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      receivedBody = Buffer.concat(chunks).toString('utf8');
      res.statusCode = statusToReturn;
      res.end('{"id":"ok"}');
    });
  });

  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => stub.close(() => resolve())));
  const addr = stub.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  const reporter = new SentryErrorReporter({
    dsn: `http://testpubkey@127.0.0.1:${port}/777`,
    environment: 'staging',
    release: 'harbouros@phase5',
  });
  assert.equal(reporter.enabled, true);

  await reporter.captureException(new Error('Simulated DB error'), {
    service: 'harbouros-api',
    tenantId: 'TEN-MUN',
    statusCode: 500,
    extra: {
      route: '/api/v1/lots',
      bank_account_number: '123456789012',
      apiSecret: 'super-secret',
    },
  });

  assert.equal(receivedPath, '/api/777/envelope/');
  assert.match(receivedAuth, /sentry_version=7/);
  assert.match(receivedAuth, /sentry_key=testpubkey/);
  const envelopeLines = receivedBody.trim().split('\n');
  assert.equal(envelopeLines.length, 3);
  const eventJson = JSON.parse(envelopeLines[2]!) as {
    environment: string;
    release: string;
    extra: Record<string, unknown>;
    tags: Record<string, string>;
  };
  assert.equal(eventJson.environment, 'staging');
  assert.equal(eventJson.release, 'harbouros@phase5');
  assert.equal(eventJson.tags.tenant_id, 'TEN-MUN');
  assert.equal(eventJson.extra.route, '/api/v1/lots');
  assert.equal(eventJson.extra.bank_account_number, '[REDACTED]');
  assert.equal(eventJson.extra.apiSecret, '[REDACTED]');

  // Upstream 500 must be swallowed without crashing request handling
  statusToReturn = 500;
  await assert.doesNotReject(() => reporter.captureMessage('Non-fatal warning', 'warning'));
});

test('Prometheus exposition & deploy/prometheus-alerts.yaml cover all 6 Phase 5 metric families', () => {
  recordHttpResponseStatus(200);
  recordHttpResponseStatus(503);
  recordLedgerVerifyOutcome('TEN-UNIT-OK', true);

  const prom = formatPrometheusMetrics({
    outboxPendingCount: 3,
    outboxPendingMaxAgeSeconds: 95.5,
    outboxDeadLetterCount: 2,
    sseClientsByTenant: [{ tenantId: 'TEN-MUN', count: 4 }],
    dbPool: { totalCount: 10, idleCount: 2, waitingCount: 1, maxCount: 20 },
  });

  assert.match(prom, /harbouros_outbox_pending_max_age_seconds 95\.5/);
  assert.match(prom, /harbouros_outbox_dead_letter_count 2/);
  assert.match(prom, /harbouros_ledger_verify_ok 1/);
  assert.match(prom, /harbouros_http_5xx_total [1-9]\d*/);
  assert.match(prom, /harbouros_sse_clients_connected\{tenant_id="TEN-MUN"\} 4/);
  assert.match(prom, /harbouros_db_pool_saturation_ratio 0\.45/);

  const alertsYaml = fs.readFileSync(
    path.resolve(process.cwd(), 'deploy/prometheus-alerts.yaml'),
    'utf8'
  );
  for (const requiredMetric of [
    'harbouros_ledger_verify_ok',
    'harbouros_outbox_pending_max_age_seconds',
    'harbouros_outbox_dead_letter_count',
    'harbouros_http_5xx_total',
    'harbouros_sse_clients_connected',
    'harbouros_db_pool_saturation_ratio',
  ]) {
    assert.ok(
      alertsYaml.includes(requiredMetric),
      `deploy/prometheus-alerts.yaml missing alert rule for ${requiredMetric}`
    );
  }
});

test('Zero TODO-REVIEW-ML markers remain in src/ and native Malayalam review registry exists', () => {
  const srcRoot = path.resolve(process.cwd(), 'src');
  const matches: string[] = [];

  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.(ts|tsx|json|js)$/.test(entry.name)) {
        const content = fs.readFileSync(full, 'utf8');
        if (content.includes('TODO-REVIEW-ML')) {
          matches.push(path.relative(process.cwd(), full));
        }
      }
    }
  }
  walk(srcRoot);
  assert.deepEqual(matches, [], `Found unresolved TODO-REVIEW-ML markers in: ${matches.join(', ')}`);

  const reviewDoc = path.resolve(process.cwd(), 'docs/I18N_MALAYALAM_REVIEW.md');
  assert.equal(fs.existsSync(reviewDoc), true, 'Expected docs/I18N_MALAYALAM_REVIEW.md to exist');
  const docContent = fs.readFileSync(reviewDoc, 'utf8');
  assert.match(docContent, /മത്സ്യത്തൊഴിലാളി/);
  assert.match(docContent, /Act 16/);
});
