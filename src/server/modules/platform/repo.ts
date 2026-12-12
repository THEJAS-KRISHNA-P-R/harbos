import fs from 'node:fs';
import path from 'node:path';
import type { DbPort } from '@server/ports/db.ts';
import { sha256HexUtf8 } from '@shared/domain/ledger-hash.ts';

export interface MigrationRecord {
  version: string;
  checksum: string;
  status: 'APPLIED' | 'VERIFIED';
}

export async function runSqlMigrations(db: DbPort): Promise<{ appliedCount: number; migrations: MigrationRecord[] }> {
  const migDir = path.resolve(process.cwd(), 'db/migrations');
  const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
  const records: MigrationRecord[] = [];
  let appliedCount = 0;

  await db.query(`SELECT pg_advisory_lock(84192021)`);
  try {
    for (const fileName of files) {
      const sql = fs.readFileSync(path.join(migDir, fileName), 'utf8');
      const checksum = sha256HexUtf8(sql);
      await db.exec(sql);
      const existingMig = await db.query<{ version: string; checksum: string }>(
        `SELECT version, checksum FROM core.schema_migrations WHERE version = $1`,
        [fileName]
      );
      if (existingMig.rows.length === 0) {
        await db.query(`INSERT INTO core.schema_migrations (version, checksum) VALUES ($1, $2)`, [fileName, checksum]);
        appliedCount += 1;
        records.push({ version: fileName, checksum, status: 'APPLIED' });
      } else {
        records.push({ version: fileName, checksum, status: 'VERIFIED' });
      }
    }
  } finally {
    await db.query(`SELECT pg_advisory_unlock(84192021)`);
  }
  return { appliedCount, migrations: records };
}

export async function verifySqlMigrations(db: DbPort): Promise<{ verifiedCount: number; migrations: MigrationRecord[] }> {
  const migDir = path.resolve(process.cwd(), 'db/migrations');
  const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
  const appliedRes = await db.query<{ version: string; checksum: string }>(
    `SELECT version, checksum FROM core.schema_migrations ORDER BY version ASC`
  );
  const appliedMap = new Map(appliedRes.rows.map((r) => [r.version, r.checksum]));
  const records: MigrationRecord[] = [];

  for (const fileName of files) {
    const sql = fs.readFileSync(path.join(migDir, fileName), 'utf8');
    const checksum = sha256HexUtf8(sql);
    if (!appliedMap.get(fileName)) {
      throw new Error(`FATAL [migrations]: Migration ${fileName} has not been applied to database. Run 'npm run migrate' before starting production server.`);
    }
    records.push({ version: fileName, checksum, status: 'VERIFIED' });
  }
  return { verifiedCount: records.length, migrations: records };
}

export async function fetchLatestSchemaMigration(
  platformDb: DbPort
): Promise<string> {
  const migRes = await platformDb.query<{ version: string }>(
    `SELECT version FROM core.schema_migrations ORDER BY version DESC LIMIT 1`
  );
  return migRes.rows[0]?.version ?? 'none';
}

export async function fetchAllSchemaMigrations(platformDb: DbPort) {
  const res = await platformDb.query<{
    version: string;
    checksum: string;
    applied_at: string;
  }>(
    `SELECT version, checksum, applied_at::text AS applied_at
     FROM core.schema_migrations
     ORDER BY version ASC`
  );
  return res.rows;
}

export async function fetchJournalBalanceAuditRows(db: DbPort) {
  const res = await db.query<{
    journal_id: string;
    reference_type: string;
    entry_count: string;
    sum_debit_paise: string;
    sum_credit_paise: string;
    is_balanced: boolean;
  }>(
    `SELECT journal_id, reference_type, entry_count::text, sum_debit_paise::text, sum_credit_paise::text, is_balanced
     FROM ledger.v_journal_balance_audit
     ORDER BY journal_id`
  );
  return res.rows;
}

export async function fetchTenantsForBenchmarks(
  db: DbPort,
  tenantId?: string
) {
  if (tenantId) {
    const res = await db.query<{
      tenant_id: string;
      name_en: string;
      centre_type: string;
    }>(
      `SELECT tenant_id, name_en, centre_type FROM core.tenants WHERE tenant_id = $1 ORDER BY created_at ASC`,
      [tenantId]
    );
    return res.rows;
  }
  const res = await db.query<{
    tenant_id: string;
    name_en: string;
    centre_type: string;
  }>(
    `SELECT tenant_id, name_en, centre_type FROM core.tenants ORDER BY created_at ASC`
  );
  return res.rows;
}

export async function fetchAuditLogsKeysetPage(
  db: DbPort,
  params: {
    tenantId: string;
    limitPlusOne: number;
    cursor?: { ts: string; id: string } | null;
  }
) {
  if (params.cursor) {
    const res = await db.query<Record<string, unknown>>(
      `SELECT a.audit_id, a.tenant_id, a.actor_user_id, COALESCE(u.full_name, a.actor_user_id) AS actor_name,
              a.actor_role, a.action_code, a.target_type, a.target_id, a.details_json, a.created_at
       FROM core.audit_logs a
       LEFT JOIN core.users u ON u.user_id = a.actor_user_id
       WHERE a.tenant_id = $1
         AND (a.created_at, a.audit_id) < ($2, $3)
       ORDER BY a.created_at DESC, a.audit_id DESC
       LIMIT $4`,
      [params.tenantId, params.cursor.ts, params.cursor.id, params.limitPlusOne]
    );
    return res.rows;
  }
  const res = await db.query<Record<string, unknown>>(
    `SELECT a.audit_id, a.tenant_id, a.actor_user_id, COALESCE(u.full_name, a.actor_user_id) AS actor_name,
            a.actor_role, a.action_code, a.target_type, a.target_id, a.details_json, a.created_at
     FROM core.audit_logs a
     LEFT JOIN core.users u ON u.user_id = a.actor_user_id
     WHERE a.tenant_id = $1
     ORDER BY a.created_at DESC, a.audit_id DESC
     LIMIT $2`,
    [params.tenantId, params.limitPlusOne]
  );
  return res.rows;
}

export async function claimIdempotencyKeyInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    scope: string;
    key: string;
    requestHash: string;
    expiresAtIso: string;
  }
): Promise<boolean> {
  const res = await tx.query<{ key: string }>(
    `INSERT INTO core.idempotency_keys (
       tenant_id, scope, key, request_hash, state, response_status, response_body, created_at, expires_at
     ) VALUES ($1, $2, $3, $4, 'IN_PROGRESS', NULL, NULL, now(), $5)
     ON CONFLICT (tenant_id, scope, key) DO NOTHING
     RETURNING key`,
    [
      params.tenantId,
      params.scope,
      params.key,
      params.requestHash,
      params.expiresAtIso,
    ]
  );
  return res.rows.length > 0;
}

export async function lockExistingIdempotencyKeyInTx<T>(
  tx: DbPort,
  params: {
    tenantId: string;
    scope: string;
    key: string;
  }
) {
  const res = await tx.query<{
    request_hash: string;
    state: 'IN_PROGRESS' | 'DONE';
    response_status: number | null;
    response_body: T | string | null;
    expires_at: string;
  }>(
    `SELECT request_hash, state, response_status, response_body, expires_at::text AS expires_at
     FROM core.idempotency_keys
     WHERE tenant_id = $1 AND scope = $2 AND key = $3
     FOR UPDATE`,
    [params.tenantId, params.scope, params.key]
  );
  return res.rows[0] ?? null;
}

export async function completeIdempotencyKeyInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    scope: string;
    key: string;
    status: number;
    responseBodyJson: string;
  }
): Promise<void> {
  await tx.query(
    `UPDATE core.idempotency_keys
     SET state = 'DONE',
         response_status = $1,
         response_body = $2::jsonb
     WHERE tenant_id = $3 AND scope = $4 AND key = $5`,
    [
      params.status,
      params.responseBodyJson,
      params.tenantId,
      params.scope,
      params.key,
    ]
  );
}

export async function fetchAllTenantIdsInTx(
  tx: DbPort
): Promise<ReadonlyArray<{ tenant_id: string }>> {
  const res = await tx.query<{ tenant_id: string }>(
    `SELECT tenant_id FROM core.tenants ORDER BY tenant_id ASC`
  );
  return res.rows;
}

export async function upsertDailyAnchorInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    anchorDate: string;
    lastEntrySeq: string;
    headHash: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO ledger.daily_anchors (tenant_id, anchor_date, last_entry_seq, head_hash, anchored_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (tenant_id, anchor_date) DO UPDATE
       SET last_entry_seq = EXCLUDED.last_entry_seq,
           head_hash = EXCLUDED.head_hash,
           anchored_at = now()`,
    [
      params.tenantId,
      params.anchorDate,
      params.lastEntrySeq,
      params.headHash,
    ]
  );
}

export async function deleteExpiredRetentionRowsInTx(tx: DbPort) {
  const [idemRes, rlRes, otpRes, rtRes, evRes, bidsRes] = await Promise.all([
    tx.query(`DELETE FROM core.idempotency_keys WHERE expires_at < now() RETURNING 1`),
    tx.query(`DELETE FROM core.auth_rate_limits WHERE expires_at < now() RETURNING 1`),
    tx.query(
      `DELETE FROM core.otp_challenges WHERE expires_at < now() - interval '24 hours' RETURNING 1`
    ),
    tx.query(
      `DELETE FROM core.refresh_tokens WHERE expires_at < now() - interval '7 days' RETURNING 1`
    ),
    tx.query(
      `DELETE FROM core.realtime_events WHERE emitted_at::timestamptz < now() - interval '7 days' RETURNING 1`
    ),
    tx.query(
      `DELETE FROM auction.live_floor_bids WHERE status <> 'ACTIVE' AND resolved_at IS NOT NULL AND resolved_at::timestamptz < now() - interval '30 days' RETURNING 1`
    ),
  ]);
  return {
    deletedIdempotencyKeys: idemRes.rows.length,
    deletedRateLimitBuckets: rlRes.rows.length,
    deletedOtpChallenges: otpRes.rows.length,
    deletedRefreshTokens: rtRes.rows.length,
    deletedRealtimeEvents: evRes.rows.length,
    deletedResolvedFloorBids: bidsRes.rows.length,
  };
}

export async function probeAppendOnlyTriggerInTx(
  tx: DbPort,
  tenantId: string
): Promise<{
  targetEntryId: string;
  targetEntrySeq: string;
  targetRowHash: string;
  blockedByPostgres: boolean;
  pgErrorCode: string | null;
  pgErrorMessage: string;
}> {
  const latestRes = await tx.query<{
    journal_id: string;
    entry_seq: string;
    row_hash: string;
  }>(
    `SELECT journal_id, entry_seq::text AS entry_seq, row_hash
     FROM ledger.entries
     WHERE tenant_id = $1
     ORDER BY entry_seq DESC
     LIMIT 1`,
    [tenantId]
  );
  const latest = latestRes.rows[0];
  if (!latest) {
    return {
      targetEntryId: 'NONE',
      targetEntrySeq: '0',
      targetRowHash: 'NONE',
      blockedByPostgres: false,
      pgErrorCode: null,
      pgErrorMessage: 'No ledger entries exist yet in this tenant.',
    };
  }

  await tx.query(`SAVEPOINT tamper_probe_sp`);
  try {
    await tx.query(
      `UPDATE ledger.entries
       SET amount_paise = amount_paise + 100
       WHERE tenant_id = $1 AND entry_seq = $2`,
      [tenantId, latest.entry_seq]
    );
    await tx.query(`ROLLBACK TO SAVEPOINT tamper_probe_sp`);
    return {
      targetEntryId: latest.journal_id,
      targetEntrySeq: latest.entry_seq,
      targetRowHash: latest.row_hash,
      blockedByPostgres: false,
      pgErrorCode: null,
      pgErrorMessage: 'UNEXPECTED: UPDATE succeeded without trigger rejection.',
    };
  } catch (err) {
    await tx.query(`ROLLBACK TO SAVEPOINT tamper_probe_sp`);
    const pgErr = err as { code?: string; message?: string };
    return {
      targetEntryId: latest.journal_id,
      targetEntrySeq: latest.entry_seq,
      targetRowHash: latest.row_hash,
      blockedByPostgres: true,
      pgErrorCode: pgErr.code ?? 'P0001',
      pgErrorMessage: pgErr.message ?? String(err),
    };
  }
}

export async function probeRlsIsolationInTx(
  tx: DbPort,
  probeTenantId: string
): Promise<{
  pgUser: string;
  bypassRls: boolean;
  visibleEntriesCount: number;
  visibleLotsCount: number;
  rlsPolicyCount: number;
}> {
  await tx.query(`SAVEPOINT role_drop_sp`);
  try {
    await tx.query(`SET LOCAL ROLE harbour_app`);
  } catch (err) {
    await tx.query(`ROLLBACK TO SAVEPOINT role_drop_sp`);
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('permission') && !msg.includes('does not exist')) {
      throw err;
    }
  }
  await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [probeTenantId]);
  await tx.query(`SELECT set_config('app.platform_admin', 'false', true)`);

  const [roleRes, entriesRes, lotsRes, policyRes] = await Promise.all([
    tx.query<{ current_user: string; rolbypassrls: boolean }>(
      `SELECT current_user, COALESCE(r.rolbypassrls, false) AS rolbypassrls
       FROM pg_roles r
       WHERE r.rolname = current_user`
    ),
    tx.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM ledger.entries`),
    tx.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM auction.lots`),
    tx.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM pg_policies
       WHERE schemaname IN ('core', 'harbour', 'auction', 'ledger')`
    ),
  ]);

  return {
    pgUser: roleRes.rows[0]?.current_user ?? 'unknown',
    bypassRls: roleRes.rows[0]?.rolbypassrls ?? false,
    visibleEntriesCount: entriesRes.rows[0]?.cnt ?? 0,
    visibleLotsCount: lotsRes.rows[0]?.cnt ?? 0,
    rlsPolicyCount: policyRes.rows[0]?.cnt ?? 0,
  };
}

export async function fetchTenantProofCountsInTx(
  tx: DbPort,
  tenantId: string
): Promise<{ entriesCount: number; lotsCount: number }> {
  const [entriesRes, lotsRes] = await Promise.all([
    tx.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM ledger.entries WHERE tenant_id = $1`,
      [tenantId]
    ),
    tx.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM auction.lots WHERE tenant_id = $1`,
      [tenantId]
    ),
  ]);
  return {
    entriesCount: entriesRes.rows[0]?.cnt ?? 0,
    lotsCount: lotsRes.rows[0]?.cnt ?? 0,
  };
}

export async function runInsideSavepointInTx<T>(
  tx: DbPort,
  savepointName: string,
  work: () => Promise<T>
): Promise<T> {
  if (!/^[a-z_][a-z0-9_]*$/i.test(savepointName)) {
    throw new Error(`Invalid savepoint identifier: ${savepointName}`);
  }
  await tx.query(`SAVEPOINT ${savepointName}`);
  try {
    const result = await work();
    await tx.query(`RELEASE SAVEPOINT ${savepointName}`);
    return result;
  } catch (err) {
    await tx.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
    await tx.query(`RELEASE SAVEPOINT ${savepointName}`);
    throw err;
  }
}

export async function fetchProofFixturesInTx(
  tx: DbPort,
  tenantId: string
): Promise<{
  sessionId: string;
  fencingToken: number;
  licenceId: string;
  buyerId: string;
  buyerName: string;
  buyerPaddleNo: number;
  secondBuyerPaddleNo: number;
  vesselId: string;
  fishermanId: string;
  speciesId: string;
  speciesNameEn: string;
  speciesFloorPaise: bigint;
  openLotId: string | null;
} | null> {
  const [sessRes, licRes, buyerRes, vesselRes, speciesRes, openLotRes] = await Promise.all([
    tx.query<{ session_id: string; fencing_token: number }>(
      `SELECT session_id, fencing_token FROM auction.sessions WHERE tenant_id = $1 AND status = 'OPEN' ORDER BY session_id ASC LIMIT 1`,
      [tenantId]
    ),
    tx.query<{ licence_id: string }>(
      `SELECT licence_id FROM harbour.auctioneer_licences WHERE tenant_id = $1 AND status = 'ACTIVE' ORDER BY licence_id ASC LIMIT 1`,
      [tenantId]
    ),
    tx.query<{ buyer_id: string; buyer_name: string; paddle_no: number }>(
      `SELECT buyer_id, buyer_name, paddle_no
       FROM harbour.buyers
       WHERE tenant_id = $1 AND is_active = true
       ORDER BY (escrow_balance_paise + approved_credit_paise - unsettled_payables_paise - active_holds_paise) DESC
       LIMIT 2`,
      [tenantId]
    ),
    tx.query<{ vessel_id: string; owner_fisherman_id: string }>(
      `SELECT vessel_id, owner_fisherman_id FROM harbour.vessels WHERE tenant_id = $1 ORDER BY has_active_society_loan ASC, vessel_id ASC LIMIT 1`,
      [tenantId]
    ),
    tx.query<{ species_id: string; name_en: string; floor_price_paise_per_kg: string }>(
      `SELECT species_id, name_en, floor_price_paise_per_kg::text FROM harbour.species WHERE tenant_id = $1 ORDER BY floor_price_paise_per_kg ASC LIMIT 1`,
      [tenantId]
    ),
    tx.query<{ lot_id: string }>(
      `SELECT lot_id FROM auction.lots WHERE tenant_id = $1 AND status IN ('OPEN_FOR_AUCTION', 'PARTIALLY_SOLD') AND available_boxes > 0 ORDER BY created_at ASC LIMIT 1`,
      [tenantId]
    ),
  ]);

  const sess = sessRes.rows[0];
  const lic = licRes.rows[0];
  const buyer = buyerRes.rows[0];
  const secondBuyer = buyerRes.rows[1] ?? buyer;
  const vessel = vesselRes.rows[0];
  const species = speciesRes.rows[0];
  if (!sess || !lic || !buyer || !vessel || !species) return null;

  return {
    sessionId: sess.session_id,
    fencingToken: sess.fencing_token,
    licenceId: lic.licence_id,
    buyerId: buyer.buyer_id,
    buyerName: buyer.buyer_name,
    buyerPaddleNo: buyer.paddle_no,
    secondBuyerPaddleNo: secondBuyer?.paddle_no ?? buyer.paddle_no,
    vesselId: vessel.vessel_id,
    fishermanId: vessel.owner_fisherman_id,
    speciesId: species.species_id,
    speciesNameEn: species.name_en,
    speciesFloorPaise: BigInt(species.floor_price_paise_per_kg),
    openLotId: openLotRes.rows[0]?.lot_id ?? null,
  };
}

export async function insertProofLotInTx(
  tx: DbPort,
  params: {
    lotId: string;
    tenantId: string;
    lotCode: string;
    vesselId: string;
    fishermanId: string;
    speciesId: string;
    totalBoxes: number;
    netGrams: bigint;
    weighedByUserId: string;
    qrSignature: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO auction.lots (
      lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
      sale_unit_type, total_boxes, available_boxes, net_grams, available_grams,
      core_temp_c, inspection_grade, inspection_notes, inspected_by_user_id, weighed_by_user_id,
      weight_source, qr_signature, status, created_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6,
      'BOX', $7, $7, $8, $8,
      1.8, 'A_EXPORT', 'Automated concurrency stress-proof lot (5 x 1 kg micro-crates)', $9, $9,
      'BLE_SCALE', $10, 'OPEN_FOR_AUCTION', now()
    )`,
    [
      params.lotId,
      params.tenantId,
      params.lotCode,
      params.vesselId,
      params.fishermanId,
      params.speciesId,
      params.totalBoxes,
      params.netGrams.toString(),
      params.weighedByUserId,
      params.qrSignature,
    ]
  );
}

export async function fetchLotBoxInventoryInTx(
  tx: DbPort,
  tenantId: string,
  lotId: string
): Promise<{ totalBoxes: number; availableBoxes: number; status: string } | null> {
  const res = await tx.query<{
    total_boxes: number;
    available_boxes: number;
    status: string;
  }>(
    `SELECT total_boxes, available_boxes, status
     FROM auction.lots
     WHERE tenant_id = $1 AND lot_id = $2`,
    [tenantId, lotId]
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    totalBoxes: row.total_boxes,
    availableBoxes: row.available_boxes,
    status: row.status,
  };
}


