import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { createApiApp } from '../../src/server/app.ts';
import { signAccessJwt } from '../../src/server/platform/auth.ts';
import { subscribeTenantRealtimeEvents } from '../../src/server/modules/realtime/index.ts';
import { verifyTenantLedgerChain } from '../../src/server/modules/ledger/verify.ts';
import { bootstrapTestDatabase } from '../helpers/pg-bootstrap.ts';
import { createIsolatedTenant } from '../helpers/fixtures.ts';

test('Phase 5 API — Bootstrap masterdataVersion stamp & live Prometheus metrics (outbox, ledger verify, 5xx, SSE, DB pool)', async (t) => {
  const { db, platformDb, close } = await bootstrapTestDatabase();
  const app = createApiApp(db, undefined, platformDb);
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await close();
  });

  const fixture = await createIsolatedTenant(platformDb, 'p5obs');
  const adminUser = fixture.users.find((u) => u.role === 'HARBOUR_ADMIN')!;
  const weigherUser = fixture.users.find((u) => u.role === 'WEIGHING_OPERATOR')!;

  const signFor = (u: {
    userId: string;
    role: string;
    fullName: string;
    phoneE164: string;
    entityRefId?: string | null;
  }) =>
    signAccessJwt({
      sub: u.userId,
      tenantId: fixture.tenantId,
      role: u.role as never,
      fullName: u.fullName,
      phoneE164: u.phoneE164,
      entityRefId: u.entityRefId ?? null,
    });

  const adminToken = await signFor(adminUser);
  const weigherToken = await signFor(weigherUser);

  // 1. GET /api/v1/bootstrap returns deterministic masterdataVersion + snapshotGeneratedAt
  const boot1Res = await fetch(`${baseUrl}/api/v1/bootstrap`, {
    headers: { authorization: `Bearer ${weigherToken}` },
  });
  assert.equal(boot1Res.status, 200);
  const boot1 = (await boot1Res.json()) as {
    masterdataVersion?: string;
    snapshotGeneratedAt?: string;
    vessels: Array<{ vessel_id: string }>;
    species: Array<{ species_id: string }>;
  };
  assert.match(boot1.masterdataVersion ?? '', /^mdv1-[0-9a-f]{12}$/);
  assert.ok(boot1.snapshotGeneratedAt && !Number.isNaN(Date.parse(boot1.snapshotGeneratedAt)));

  // Second read with unchanged masterdata produces identical version stamp
  const boot1AgainRes = await fetch(`${baseUrl}/api/v1/bootstrap`, {
    headers: { authorization: `Bearer ${weigherToken}` },
  });
  const boot1Again = (await boot1AgainRes.json()) as { masterdataVersion?: string };
  assert.equal(boot1Again.masterdataVersion, boot1.masterdataVersion);

  // Weighing a new lot mutates open lots -> masterdataVersion changes deterministically
  const createLotRes = await fetch(`${baseUrl}/api/v1/lots`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${weigherToken}`,
    },
    body: JSON.stringify({
      vesselId: boot1.vessels[0]!.vessel_id,
      speciesId: boot1.species[0]!.species_id,
      totalBoxes: 3,
      netGrams: '75000',
      coreTempC: 1.5,
      weightSource: 'BLE_SCALE',
    }),
  });
  assert.equal(createLotRes.status, 201);

  const boot2Res = await fetch(`${baseUrl}/api/v1/bootstrap`, {
    headers: { authorization: `Bearer ${weigherToken}` },
  });
  const boot2 = (await boot2Res.json()) as { masterdataVersion?: string };
  assert.match(boot2.masterdataVersion ?? '', /^mdv1-[0-9a-f]{12}$/);
  assert.notEqual(
    boot2.masterdataVersion,
    boot1.masterdataVersion,
    'masterdataVersion must change when an open lot is added'
  );

  // 2. Seed aged PENDING outbox event + DEAD_LETTER event, attach an SSE client, and run ledger verification
  const pendingEventId = `OUT-PEND-${crypto.randomUUID().slice(0, 8)}`;
  const deadEventId = `OUT-DEAD-${crypto.randomUUID().slice(0, 8)}`;
  await platformDb.query(
    `INSERT INTO sync.outbox_events (
       event_id, tenant_id, channel, recipient, template_code, payload_json,
       status, attempts, created_at
     ) VALUES
       ($1, $3, 'SMS', '+919447000099', 'LOT_SOLD', '{}', 'PENDING', 0, now() - interval '95 seconds'),
       ($2, $3, 'SMS', '+919447000099', 'UNKNOWN_DLT_CODE', '{}', 'DEAD_LETTER', 5, now() - interval '30 seconds')`,
    [pendingEventId, deadEventId, fixture.tenantId]
  );

  const unsubscribeSse = subscribeTenantRealtimeEvents(fixture.tenantId, () => undefined);
  t.after(() => unsubscribeSse());

  const ledgerCheck = await verifyTenantLedgerChain(platformDb, fixture.tenantId);
  assert.equal(ledgerCheck.verified, true);

  // 3. Scrape GET /api/v1/metrics in Prometheus text exposition format
  const promRes = await fetch(`${baseUrl}/api/v1/metrics`, {
    headers: {
      authorization: `Bearer ${adminToken}`,
      accept: 'text/plain',
    },
  });
  assert.equal(promRes.status, 200);
  const contentType = promRes.headers.get('content-type') ?? '';
  assert.match(contentType, /text\/plain/);
  const promText = await promRes.text();

  // Assert all 6 Prometheus metric families with real live values
  const pendingAgeMatch = promText.match(/harbouros_outbox_pending_max_age_seconds (\d+(?:\.\d+)?)/);
  assert.ok(pendingAgeMatch, 'Expected harbouros_outbox_pending_max_age_seconds metric');
  assert.ok(
    Number(pendingAgeMatch[1]) >= 60,
    `Expected pending outbox max age >= 60s, got ${pendingAgeMatch[1]}`
  );

  const deadCountMatch = promText.match(/harbouros_outbox_dead_letter_count (\d+)/);
  assert.ok(deadCountMatch, 'Expected harbouros_outbox_dead_letter_count metric');
  assert.ok(
    Number(deadCountMatch[1]) >= 1,
    `Expected dead letter count >= 1, got ${deadCountMatch[1]}`
  );

  assert.match(promText, /harbouros_ledger_verify_ok 1/);
  assert.match(promText, /harbouros_http_5xx_total \d+/);
  assert.match(promText, /harbouros_http_requests_total [1-9]\d*/);
  assert.match(
    promText,
    new RegExp(`harbouros_sse_clients_connected\\{tenant_id="${fixture.tenantId}"\\} 1`)
  );
  assert.match(promText, /harbouros_db_pool_saturation_ratio \d+(?:\.\d+)?/);
});
