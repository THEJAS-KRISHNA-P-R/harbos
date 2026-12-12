import type { DbPort } from '@server/ports/db.ts';
import type { Role } from '@shared/contracts/rbac.ts';

export interface AdminUserRow {
  user_id: string;
  tenant_id: string;
  tenant_name_en: string;
  phone_e164: string;
  full_name: string;
  role: Role;
  entity_ref_id: string | null;
  is_active: boolean;
  preferred_locale: string;
  sessions_revoked_at: string | null;
  has_supervisor_pin: boolean;
  otp_locked_until: string | null;
  erased_at: string | null;
}

export async function insertAdminAuditInTx(
  tx: DbPort,
  params: {
    auditId: string;
    tenantId: string;
    actorUserId: string;
    actorRole: Role;
    actionCode: string;
    targetType: string;
    targetId: string;
    details: Record<string, unknown>;
    nowIso: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO core.audit_logs (
       audit_id, tenant_id, actor_user_id, actor_role, action_code,
       target_type, target_id, details_json, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      params.auditId,
      params.tenantId,
      params.actorUserId,
      params.actorRole,
      params.actionCode,
      params.targetType,
      params.targetId,
      JSON.stringify(params.details),
      params.nowIso,
    ]
  );
}

export async function listAdminUsersInTx(
  tx: DbPort,
  params: {
    tenantId?: string | undefined;
    q?: string | undefined;
    role?: Role | undefined;
    isActive?: boolean | undefined;
    limit: number;
  }
): Promise<ReadonlyArray<AdminUserRow>> {
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (params.tenantId) {
    values.push(params.tenantId);
    conditions.push(`u.tenant_id = $${values.length}`);
  }
  if (params.role) {
    values.push(params.role);
    conditions.push(`u.role = $${values.length}`);
  }
  if (typeof params.isActive === 'boolean') {
    values.push(params.isActive);
    conditions.push(`u.is_active = $${values.length}`);
  }
  if (params.q && params.q.trim()) {
    values.push(`%${params.q.trim().toLowerCase()}%`);
    const p = `$${values.length}`;
    conditions.push(
      `(LOWER(u.full_name) LIKE ${p} OR LOWER(u.phone_e164) LIKE ${p} OR LOWER(u.user_id) LIKE ${p} OR LOWER(COALESCE(u.entity_ref_id, '')) LIKE ${p})`
    );
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  values.push(params.limit);

  const res = await tx.query<AdminUserRow>(
    `SELECT u.user_id, u.tenant_id, COALESCE(t.name_en, u.tenant_id) AS tenant_name_en,
            u.phone_e164, u.full_name, u.role, u.entity_ref_id, u.is_active,
            u.preferred_locale,
            u.sessions_revoked_at::text AS sessions_revoked_at,
            (u.supervisor_pin_hash IS NOT NULL AND u.supervisor_pin_hash <> '') AS has_supervisor_pin,
            (
              SELECT MAX(c.locked_until)::text
              FROM core.otp_challenges c
              WHERE c.phone_e164 = u.phone_e164
                AND c.locked_until IS NOT NULL
                AND c.locked_until > NOW()
            ) AS otp_locked_until,
            u.erased_at::text AS erased_at
     FROM core.users u
     LEFT JOIN core.tenants t ON t.tenant_id = u.tenant_id
     ${whereSql}
     ORDER BY u.is_active DESC, u.role ASC, u.full_name ASC
     LIMIT $${values.length}`,
    values
  );
  return res.rows;
}

export async function fetchTargetUserInTx(tx: DbPort, userId: string) {
  const res = await tx.query<{
    user_id: string;
    tenant_id: string;
    phone_e164: string;
    full_name: string;
    role: Role;
    entity_ref_id: string | null;
    is_active: boolean;
    preferred_locale: string;
    sessions_revoked_at: string | null;
  }>(
    `SELECT user_id, tenant_id, phone_e164, full_name, role, entity_ref_id,
            is_active, preferred_locale, sessions_revoked_at::text AS sessions_revoked_at
     FROM core.users
     WHERE user_id = $1
     LIMIT 1`,
    [userId]
  );
  return res.rows[0] ?? null;
}

export async function updateAdminUserInTx(
  tx: DbPort,
  params: {
    userId: string;
    fullName: string;
    role: Role;
    entityRefId: string | null;
    preferredLocale: string;
  }
): Promise<void> {
  await tx.query(
    `UPDATE core.users
     SET full_name = $1, role = $2, entity_ref_id = $3, preferred_locale = $4
     WHERE user_id = $5`,
    [
      params.fullName,
      params.role,
      params.entityRefId,
      params.preferredLocale,
      params.userId,
    ]
  );
}

export async function setAdminUserActiveStatusInTx(
  tx: DbPort,
  params: { userId: string; isActive: boolean; nowIso: string }
): Promise<void> {
  if (!params.isActive) {
    await tx.query(
      `UPDATE core.users SET is_active = false, sessions_revoked_at = $1 WHERE user_id = $2`,
      [params.nowIso, params.userId]
    );
    await tx.query(
      `UPDATE core.refresh_tokens SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL`,
      [params.nowIso, params.userId]
    );
    return;
  }
  await tx.query(
    `UPDATE core.users SET is_active = true WHERE user_id = $1`,
    [params.userId]
  );
}

export async function revokeUserSessionsInTx(
  tx: DbPort,
  params: { userId: string; nowIso: string }
): Promise<number> {
  await tx.query(
    `UPDATE core.users SET sessions_revoked_at = $1 WHERE user_id = $2`,
    [params.nowIso, params.userId]
  );
  const res = await tx.query<{ token_hash: string }>(
    `UPDATE core.refresh_tokens
     SET revoked_at = $1
     WHERE user_id = $2 AND revoked_at IS NULL
     RETURNING token_hash`,
    [params.nowIso, params.userId]
  );
  return res.rows.length;
}

export async function clearOtpLockoutForPhoneInTx(
  tx: DbPort,
  phoneE164: string
): Promise<number> {
  const res = await tx.query<{ challenge_id: string }>(
    `UPDATE core.otp_challenges
     SET locked_until = NULL, attempts = 0
     WHERE phone_e164 = $1 AND (locked_until IS NOT NULL OR attempts > 0)
     RETURNING challenge_id`,
    [phoneE164]
  );
  return res.rows.length;
}

export async function updateUserSupervisorPinInTx(
  tx: DbPort,
  params: { userId: string; pinHash: string }
): Promise<void> {
  await tx.query(
    `UPDATE core.users
     SET supervisor_pin_hash = $1, pin_code = 'HASHED'
     WHERE user_id = $2`,
    [params.pinHash, params.userId]
  );
}

export async function listTenantsWithStatsInTx(tx: DbPort) {
  const res = await tx.query<Record<string, unknown>>(
    `SELECT t.tenant_id, t.slug, t.short_code, t.name_en, t.name_ml,
            t.centre_type, t.floor_enforcement, t.timezone,
            COALESCE(t.status, 'ACTIVE') AS status,
            t.suspended_at::text AS suspended_at,
            t.suspension_reason,
            t.offboarded_at::text AS offboarded_at,
            t.gstin, t.state_code, t.legal_name, t.registered_address,
            t.created_at::text AS created_at,
            (SELECT COUNT(*)::int FROM core.users u WHERE u.tenant_id = t.tenant_id AND u.is_active = true) AS active_users_count,
            (SELECT COUNT(*)::int FROM auction.lots l WHERE l.tenant_id = t.tenant_id) AS total_lots_count,
            s.plan_code AS saas_plan_code,
            s.status AS saas_billing_status,
            s.monthly_fee_paise::text AS saas_monthly_fee_paise
     FROM core.tenants t
     LEFT JOIN core.saas_subscriptions s ON s.tenant_id = t.tenant_id
     ORDER BY t.created_at ASC`
  );
  return res.rows;
}

export async function fetchTenantByIdForAdminInTx(tx: DbPort, tenantId: string) {
  const res = await tx.query<{
    tenant_id: string;
    slug: string;
    short_code: string;
    name_en: string;
    name_ml: string;
    status: 'ACTIVE' | 'SUSPENDED' | 'OFFBOARDED';
    suspended_at: string | null;
    suspension_reason: string | null;
    offboarded_at: string | null;
    timezone: string;
    gstin: string | null;
    state_code: string;
    legal_name: string | null;
  }>(
    `SELECT tenant_id, slug, short_code, name_en, name_ml,
            COALESCE(status, 'ACTIVE') AS status,
            suspended_at::text AS suspended_at,
            suspension_reason,
            offboarded_at::text AS offboarded_at,
            timezone, gstin, state_code, legal_name
     FROM core.tenants
     WHERE tenant_id = $1
     LIMIT 1`,
    [tenantId]
  );
  return res.rows[0] ?? null;
}

export async function updateTenantStatusInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    status: 'ACTIVE' | 'SUSPENDED' | 'OFFBOARDED';
    reason: string | null;
    nowIso: string;
  }
): Promise<void> {
  if (params.status === 'SUSPENDED') {
    await tx.query(
      `UPDATE core.tenants
       SET status = 'SUSPENDED', suspended_at = $1, suspension_reason = $2
       WHERE tenant_id = $3`,
      [params.nowIso, params.reason, params.tenantId]
    );
    return;
  }
  if (params.status === 'OFFBOARDED') {
    await tx.query(
      `UPDATE core.tenants
       SET status = 'OFFBOARDED', offboarded_at = $1, suspension_reason = COALESCE($2, suspension_reason)
       WHERE tenant_id = $3`,
      [params.nowIso, params.reason, params.tenantId]
    );
    await tx.query(
      `UPDATE core.users
       SET is_active = false, sessions_revoked_at = $1
       WHERE tenant_id = $2 AND role <> 'SUPER_ADMIN'`,
      [params.nowIso, params.tenantId]
    );
    await tx.query(
      `UPDATE core.refresh_tokens
       SET revoked_at = $1
       WHERE tenant_id = $2 AND revoked_at IS NULL`,
      [params.nowIso, params.tenantId]
    );
    return;
  }
  await tx.query(
    `UPDATE core.tenants
     SET status = 'ACTIVE', suspended_at = NULL, suspension_reason = NULL
     WHERE tenant_id = $1`,
    [params.tenantId]
  );
}

export async function fetchTenantFullExportInTx(tx: DbPort, tenantId: string) {
  const [
    tenantRes,
    policiesRes,
    usersRes,
    templatesRes,
    societiesRes,
    fishermenRes,
    vesselsRes,
    licencesRes,
    buyersRes,
    bankAccountsRes,
    speciesRes,
    floorsRes,
    sessionsRes,
    lotsRes,
    bidsRes,
    allocationsRes,
    accountsRes,
    journalsRes,
    entriesRes,
    payoutBatchesRes,
    payoutItemsRes,
    receiptsRes,
    gstDocsRes,
    gstLinesRes,
    saasSubRes,
    saasInvRes,
    auditRes,
  ] = await Promise.all([
    tx.query<Record<string, unknown>>(
      `SELECT * FROM core.tenants WHERE tenant_id = $1`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM core.commission_policies WHERE tenant_id = $1 ORDER BY version_num ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT user_id, tenant_id, phone_e164, full_name, role, entity_ref_id, is_active,
              preferred_locale, consent_version, consent_at, erased_at, sessions_revoked_at
       FROM core.users WHERE tenant_id = $1 ORDER BY user_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM core.notification_templates WHERE tenant_id = $1 ORDER BY template_code ASC, locale ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM harbour.coop_societies WHERE tenant_id = $1 ORDER BY society_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM harbour.fishermen WHERE tenant_id = $1 ORDER BY fisherman_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM harbour.vessels WHERE tenant_id = $1 ORDER BY vessel_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM harbour.auctioneer_licences WHERE tenant_id = $1 ORDER BY licence_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM harbour.buyers WHERE tenant_id = $1 ORDER BY buyer_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT bank_account_id, tenant_id, beneficiary_type, beneficiary_entity_id, holder_name,
              ifsc_code, account_number_masked, bank_name, branch_name, verification_status,
              verification_method, verified_at, is_active, erased_at, created_at
       FROM harbour.beneficiary_bank_accounts
       WHERE tenant_id = $1 ORDER BY bank_account_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM harbour.species WHERE tenant_id = $1 ORDER BY code ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM auction.floors WHERE tenant_id = $1 ORDER BY floor_code ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM auction.sessions WHERE tenant_id = $1 ORDER BY session_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM auction.lots WHERE tenant_id = $1 ORDER BY lot_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM auction.live_floor_bids WHERE tenant_id = $1 ORDER BY bid_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM auction.sale_allocations WHERE tenant_id = $1 ORDER BY allocation_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM ledger.accounts WHERE tenant_id = $1 ORDER BY account_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM ledger.journals WHERE tenant_id = $1 ORDER BY created_at ASC, journal_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM ledger.entries WHERE tenant_id = $1 ORDER BY entry_seq ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM ledger.payout_batches WHERE tenant_id = $1 ORDER BY batch_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM ledger.payout_batch_items WHERE tenant_id = $1 ORDER BY item_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM ledger.buyer_receipts WHERE tenant_id = $1 ORDER BY receipt_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM ledger.gst_documents WHERE tenant_id = $1 ORDER BY document_number ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM ledger.gst_document_lines WHERE tenant_id = $1 ORDER BY line_id ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM core.saas_subscriptions WHERE tenant_id = $1`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM ledger.saas_invoices WHERE tenant_id = $1 ORDER BY billing_month ASC`,
      [tenantId]
    ),
    tx.query<Record<string, unknown>>(
      `SELECT * FROM core.audit_logs WHERE tenant_id = $1 ORDER BY created_at ASC`,
      [tenantId]
    ),
  ]);

  return {
    tenant: tenantRes.rows[0] ?? null,
    commissionPolicies: policiesRes.rows,
    users: usersRes.rows,
    notificationTemplates: templatesRes.rows,
    societies: societiesRes.rows,
    fishermen: fishermenRes.rows,
    vessels: vesselsRes.rows,
    auctioneerLicences: licencesRes.rows,
    buyers: buyersRes.rows,
    beneficiaryBankAccounts: bankAccountsRes.rows,
    speciesCatalog: speciesRes.rows,
    auctionFloors: floorsRes.rows,
    auctionSessions: sessionsRes.rows,
    lots: lotsRes.rows,
    bids: bidsRes.rows,
    allocations: allocationsRes.rows,
    ledgerAccounts: accountsRes.rows,
    ledgerJournals: journalsRes.rows,
    ledgerEntries: entriesRes.rows,
    payoutBatches: payoutBatchesRes.rows,
    payoutBatchItems: payoutItemsRes.rows,
    buyerReceipts: receiptsRes.rows,
    gstDocuments: gstDocsRes.rows,
    gstDocumentLines: gstLinesRes.rows,
    saasSubscription: saasSubRes.rows[0] ?? null,
    saasInvoices: saasInvRes.rows,
    auditLogs: auditRes.rows,
  };
}
