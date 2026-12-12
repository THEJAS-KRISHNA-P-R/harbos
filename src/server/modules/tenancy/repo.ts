import type { DbPort } from '@server/ports/db.ts';
import type { Role } from '@shared/contracts/rbac.ts';
import type { CentreType, CommercialMode, FloorEnforcement } from '@shared/ids.ts';

export async function fetchAllTenantsPlatformInTx(tx: DbPort) {
  const res = await tx.query<Record<string, unknown>>(
    `SELECT * FROM core.tenants ORDER BY name_en ASC`
  );
  return res.rows;
}

export async function findExistingSuperAdminsPlatformInTx(tx: DbPort) {
  const res = await tx.query<{
    user_id: string;
    tenant_id: string;
    phone_e164: string;
    full_name: string;
    is_active: boolean;
  }>(
    `SELECT user_id, tenant_id, phone_e164, full_name, is_active
     FROM core.users
     WHERE role = 'SUPER_ADMIN'
     ORDER BY user_id ASC`
  );
  return res.rows;
}

export async function findUserByPhonePlatformInTx(
  tx: DbPort,
  phoneE164: string
) {
  const res = await tx.query<{
    user_id: string;
    tenant_id: string;
    phone_e164: string;
    full_name: string;
    role: Role;
    is_active: boolean;
  }>(
    `SELECT user_id, tenant_id, phone_e164, full_name, role, is_active
     FROM core.users
     WHERE phone_e164 = $1
     LIMIT 1`,
    [phoneE164]
  );
  return res.rows[0] ?? null;
}

export async function findFirstTenantIdPlatformInTx(
  tx: DbPort
): Promise<string | null> {
  const res = await tx.query<{ tenant_id: string }>(
    `SELECT tenant_id FROM core.tenants ORDER BY created_at ASC, tenant_id ASC LIMIT 1`
  );
  return res.rows[0]?.tenant_id ?? null;
}

export async function findTenantByIdPlatformInTx(
  tx: DbPort,
  tenantId: string
): Promise<string | null> {
  const res = await tx.query<{ tenant_id: string }>(
    `SELECT tenant_id FROM core.tenants WHERE tenant_id = $1 LIMIT 1`,
    [tenantId]
  );
  return res.rows[0]?.tenant_id ?? null;
}

export async function resolveUniqueShortCodeInTx(
  tx: DbPort,
  baseShortCode: string
): Promise<string> {
  let shortCode = baseShortCode;
  let suffix = 1;
  while (true) {
    const existing = await tx.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM core.tenants WHERE short_code = $1`,
      [shortCode]
    );
    if (existing.rows.length === 0) return shortCode;
    const suffixStr = String(suffix++);
    shortCode = `${baseShortCode.slice(0, Math.max(2, 6 - suffixStr.length))}${suffixStr}`;
  }
}

export async function insertHonestTenantInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    slug: string;
    shortCode: string;
    nameEn: string;
    nameMl: string;
    preset: CentreType;
    floorEnforcement: FloorEnforcement;
    policyId: string;
    hmsAcc: string;
    coopAcc: string;
    revAcc: string;
    gstAcc: string;
    bankAcc: string;
    auctBps: number;
    hmsBps: number;
    bonusBps: number;
    coopBps: number;
    legalBasisRef: string;
    effectiveFromDate: string;
    genesisHash: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO core.tenants (
      tenant_id, slug, short_code, name_en, name_ml, centre_type, floor_enforcement,
      active_policy_id, hms_account_id, coop_pool_account_id,
      harbouros_revenue_account_id, gst_payable_account_id
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      params.tenantId,
      params.slug,
      params.shortCode,
      params.nameEn,
      params.nameMl,
      params.preset,
      params.floorEnforcement,
      params.policyId,
      params.hmsAcc,
      params.coopAcc,
      params.revAcc,
      params.gstAcc,
    ]
  );

  await tx.query(
    `INSERT INTO core.commission_policies (
      policy_id, tenant_id, version_num, commercial_mode, commission_bps,
      auctioneer_share_bps, hms_share_bps, fisher_bonus_share_bps, coop_share_bps,
      notification_ref, legal_basis_ref, effective_from
    ) VALUES ($1, $2, 1, 'FIXED_SAAS_ONLY', 500, $3, $4, $5, $6, 'GO(P) No. 18/2021/F&PD', $7, $8)`,
    [
      params.policyId,
      params.tenantId,
      params.auctBps,
      params.hmsBps,
      params.bonusBps,
      params.coopBps,
      params.legalBasisRef,
      params.effectiveFromDate,
    ]
  );

  await tx.query(
    `INSERT INTO ledger.heads (tenant_id, last_entry_seq, last_row_hash) VALUES ($1, 0, $2)`,
    [params.tenantId, params.genesisHash]
  );

  const institutionalAccounts: ReadonlyArray<
    [string, string, string, string, string]
  > = [
    [
      params.hmsAcc,
      'HMS_FUND',
      `2100-${params.slug}`,
      `${params.nameEn} HMS Account`,
      `HMS-${params.slug}`,
    ],
    [
      params.coopAcc,
      'COOP_SOCIETY_FUND',
      `2200-${params.slug}`,
      `${params.nameEn} Co-op Pool`,
      `COOP-POOL-${params.slug}`,
    ],
    [
      params.revAcc,
      'HARBOUROS_REVENUE',
      `4000-${params.slug}`,
      `${params.nameEn} Platform Revenue`,
      'HARBOUROS',
    ],
    [
      params.gstAcc,
      'GST_PAYABLE',
      `2400-${params.slug}`,
      `${params.nameEn} GST Payable`,
      'TAX-GST',
    ],
    [
      params.bankAcc,
      'BANK_CLEARING',
      `1100-${params.slug}`,
      `${params.nameEn} Nodal Clearing`,
      `HMS-${params.slug}`,
    ],
  ];

  for (const [accId, kind, code, label, ownerId] of institutionalAccounts) {
    await tx.query(
      `INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
       VALUES ($1, $2, $3, $4, $5, $6, 0)`,
      [accId, params.tenantId, kind, code, label, ownerId]
    );
  }

  const nowIso = new Date().toISOString();
  await tx.query(
    `INSERT INTO auction.floors (
      floor_id, tenant_id, floor_code, name_en, name_ml,
      auction_mode, min_bid_increment_paise, dutch_interval_sec,
      is_active, created_at, updated_at
    ) VALUES ($1, $2, 'PIT-01', 'Main Auction Pit 1', 'പ്രധാന ലേല തട്ട് 1', 'PHYSICAL_SHOUT', 1000, 3, true, $3, $3)
    ON CONFLICT (floor_id) DO NOTHING`,
    [`FLR-${params.tenantId}-01`, params.tenantId, nowIso]
  );
}

export async function insertTenantUserInTx(
  tx: DbPort,
  params: {
    userId: string;
    tenantId: string;
    phoneE164: string;
    fullName: string;
    role: Role;
    pinCode: string;
    pinHash: string;
    entityRefId: string | null;
    preferredLocale?: 'ml' | 'en';
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO core.users (
      user_id, tenant_id, phone_e164, full_name, role, pin_code,
      supervisor_pin_hash, entity_ref_id, is_active, preferred_locale
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9)`,
    [
      params.userId,
      params.tenantId,
      params.phoneE164,
      params.fullName,
      params.role,
      params.pinCode,
      params.pinHash,
      params.entityRefId,
      params.preferredLocale ?? 'ml',
    ]
  );
}

export async function insertCommissionPolicyVersionInTx(
  tx: DbPort,
  params: {
    tenantId: string;
    commercialMode: CommercialMode;
    commissionBps: number;
    auctioneerShareBps: number;
    hmsShareBps: number;
    fisherBonusShareBps: number;
    coopShareBps: number;
    notificationRef: string;
    legalBasisRef: string;
    legalSignoffRef: string | null;
    legalSignoffDate: string | null;
    effectiveFromDate: string;
  }
): Promise<{ ver: number; policyId: string }> {
  const verRes = await tx.query<{ next_ver: number }>(
    `SELECT COALESCE(MAX(version_num), 0) + 1 AS next_ver FROM core.commission_policies WHERE tenant_id = $1`,
    [params.tenantId]
  );
  const ver = verRes.rows[0]?.next_ver ?? 2;
  const policyId = `POL-${params.tenantId.toUpperCase()}-V${ver}`;

  await tx.query(
    `INSERT INTO core.commission_policies (
      policy_id, tenant_id, version_num, commercial_mode, commission_bps,
      auctioneer_share_bps, hms_share_bps, fisher_bonus_share_bps, coop_share_bps,
      notification_ref, legal_basis_ref, legal_signoff_ref, legal_signoff_date, effective_from
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      policyId,
      params.tenantId,
      ver,
      params.commercialMode,
      params.commissionBps,
      params.auctioneerShareBps,
      params.hmsShareBps,
      params.fisherBonusShareBps,
      params.coopShareBps,
      params.notificationRef,
      params.legalBasisRef,
      params.legalSignoffRef,
      params.legalSignoffDate,
      params.effectiveFromDate,
    ]
  );

  await tx.query(
    `UPDATE core.tenants SET active_policy_id = $1 WHERE tenant_id = $2`,
    [policyId, params.tenantId]
  );

  return { ver, policyId };
}

export async function fetchWorkspaceBootstrapCollectionsInTx(
  tx: DbPort,
  tenantId: string,
  scope?: { role: Role; entityRefId: string | null }
) {
  const isFisherman = scope?.role === 'FISHERMAN_BOAT_OWNER' && Boolean(scope.entityRefId);
  const isBuyer = scope?.role === 'WHOLESALE_BUYER' && Boolean(scope.entityRefId);
  const entityId = scope?.entityRefId ?? null;

  const lotsQuery = isFisherman && entityId
    ? tx.query(
        `SELECT * FROM auction.lots WHERE tenant_id = $1 AND fisherman_id = $2 ORDER BY created_at DESC LIMIT 100`,
        [tenantId, entityId]
      )
    : tx.query(
        `SELECT * FROM auction.lots
         WHERE tenant_id = $1
         ORDER BY CASE WHEN status IN ('OPEN_FOR_AUCTION','PARTIALLY_SOLD','WEIGHED_PENDING_INSPECTION') THEN 0 ELSE 1 END,
                  created_at DESC
         LIMIT 100`,
        [tenantId]
      );

  const allocsQuery = isBuyer && entityId
    ? tx.query(
        `SELECT * FROM auction.sale_allocations WHERE tenant_id = $1 AND buyer_id = $2 ORDER BY created_at DESC LIMIT 100`,
        [tenantId, entityId]
      )
    : isFisherman && entityId
      ? tx.query(
          `SELECT sa.*
           FROM auction.sale_allocations sa
           JOIN auction.lots l ON l.lot_id = sa.lot_id AND l.tenant_id = sa.tenant_id
           WHERE sa.tenant_id = $1 AND l.fisherman_id = $2
           ORDER BY sa.created_at DESC
           LIMIT 100`,
          [tenantId, entityId]
        )
      : tx.query(
          `SELECT * FROM auction.sale_allocations WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100`,
          [tenantId]
        );

  const [
    tenantRes,
    allTenantsRes,
    policiesRes,
    usersRes,
    societiesRes,
    fishermenRes,
    vesselsRes,
    licencesRes,
    buyersRes,
    speciesRes,
    lotsRes,
    sessionsRes,
    floorsRes,
    allocationsRes,
    accountsRes,
    journalsRes,
    entriesRes,
    reversalsRes,
    outboxRes,
  ] = await Promise.all([
    tx.query(`SELECT * FROM core.tenants WHERE tenant_id = $1`, [tenantId]),
    tx.query(`SELECT * FROM core.tenants WHERE tenant_id = $1`, [tenantId]),
    tx.query(
      `SELECT * FROM core.commission_policies WHERE tenant_id = $1 ORDER BY version_num DESC LIMIT 50`,
      [tenantId]
    ),
    tx.query(
      `SELECT user_id, tenant_id, phone_e164, full_name, role, entity_ref_id, is_active FROM core.users WHERE tenant_id = $1`,
      [tenantId]
    ),
    tx.query(`SELECT * FROM harbour.coop_societies WHERE tenant_id = $1`, [tenantId]),
    tx.query(`SELECT * FROM harbour.fishermen WHERE tenant_id = $1`, [tenantId]),
    tx.query(`SELECT * FROM harbour.vessels WHERE tenant_id = $1`, [tenantId]),
    tx.query(`SELECT * FROM harbour.auctioneer_licences WHERE tenant_id = $1`, [tenantId]),
    tx.query(`SELECT * FROM harbour.buyers WHERE tenant_id = $1 ORDER BY paddle_no ASC`, [tenantId]),
    tx.query(`SELECT * FROM harbour.species WHERE tenant_id = $1 ORDER BY code ASC`, [tenantId]),
    lotsQuery,
    tx.query(`SELECT * FROM auction.sessions WHERE tenant_id = $1`, [tenantId]),
    tx.query(`SELECT * FROM auction.floors WHERE tenant_id = $1 AND is_active = true ORDER BY floor_code ASC`, [tenantId]),
    allocsQuery,
    tx.query(`SELECT * FROM ledger.accounts WHERE tenant_id = $1 ORDER BY code ASC`, [tenantId]),
    tx.query(`SELECT * FROM ledger.journals WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50`, [tenantId]),
    tx.query(`SELECT * FROM ledger.entries WHERE tenant_id = $1 ORDER BY entry_seq DESC LIMIT 50`, [tenantId]),
    tx.query(`SELECT * FROM ledger.reversal_requests WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50`, [tenantId]),
    tx.query(`SELECT * FROM sync.outbox_events WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 30`, [tenantId]),
  ]);

  return {
    tenantRows: tenantRes.rows,
    allTenantsRows: allTenantsRes.rows,
    policiesRows: policiesRes.rows,
    usersRows: usersRes.rows,
    societiesRows: societiesRes.rows,
    fishermenRows: fishermenRes.rows,
    vesselsRows: vesselsRes.rows,
    licencesRows: licencesRes.rows,
    buyersRows: buyersRes.rows,
    speciesRows: speciesRes.rows,
    lotsRows: lotsRes.rows,
    sessionsRows: sessionsRes.rows,
    floorsRows: floorsRes.rows,
    allocationsRows: allocationsRes.rows,
    accountsRows: accountsRes.rows,
    journalsRows: journalsRes.rows,
    entriesRows: entriesRes.rows,
    reversalsRows: reversalsRes.rows,
    outboxRows: outboxRes.rows,
  };
}

export async function fetchFisherPassbookData(
  db: DbPort,
  params: {
    tenantId: string;
    fishermanId: string;
    cursor?: { ts: string; id: string } | null | undefined;
    limitPlusOne: number;
  }
) {
  const fisherRes = await db.query<Record<string, unknown>>(
    `SELECT f.*, COALESCE(ap.balance_paise, 0)::text AS payable_balance_paise,
            COALESCE(ab.balance_paise, 0)::text AS bonus_escrow_balance_paise
     FROM harbour.fishermen f
     LEFT JOIN ledger.accounts ap ON ap.account_id = f.payable_account_id AND ap.tenant_id = f.tenant_id
     LEFT JOIN ledger.accounts ab ON ab.account_id = f.bonus_escrow_account_id AND ab.tenant_id = f.tenant_id
     WHERE f.tenant_id = $1 AND f.fisherman_id = $2
     LIMIT 1`,
    [params.tenantId, params.fishermanId]
  );
  const fisherman = fisherRes.rows[0] ?? null;
  if (!fisherman) return null;

  const allocConds = ['sa.tenant_id = $1', 'l.fisherman_id = $2'];
  const allocVals: unknown[] = [params.tenantId, params.fishermanId];
  if (params.cursor) {
    allocVals.push(params.cursor.ts, params.cursor.id);
    allocConds.push(`(sa.created_at, sa.allocation_id) < ($${allocVals.length - 1}, $${allocVals.length})`);
  }
  allocVals.push(params.limitPlusOne);

  const [vesselsRes, lotsRes, allocsRes, totalsRes, payoutItemsRes] = await Promise.all([
    db.query<Record<string, unknown>>(
      `SELECT * FROM harbour.vessels WHERE tenant_id = $1 AND owner_fisherman_id = $2 ORDER BY vessel_name_en ASC`,
      [params.tenantId, params.fishermanId]
    ),
    db.query<Record<string, unknown>>(
      `SELECT * FROM auction.lots WHERE tenant_id = $1 AND fisherman_id = $2 ORDER BY created_at DESC LIMIT 100`,
      [params.tenantId, params.fishermanId]
    ),
    db.query<Record<string, unknown>>(
      `SELECT sa.*, l.lot_code, l.species_id, l.business_date
       FROM auction.sale_allocations sa
       JOIN auction.lots l ON l.lot_id = sa.lot_id AND l.tenant_id = sa.tenant_id
       WHERE ${allocConds.join(' AND ')}
       ORDER BY sa.created_at DESC, sa.allocation_id DESC
       LIMIT $${allocVals.length}`,
      allocVals
    ),
    db.query<{
      allocation_count: number;
      gross_hammer_paise: string;
      fisherman_net_paise: string;
      bonus_escrow_paise: string;
    }>(
      `SELECT COUNT(*)::int AS allocation_count,
              COALESCE(SUM(sa.hammer_paise), 0)::text AS gross_hammer_paise,
              COALESCE(SUM(sa.fisherman_net_paise), 0)::text AS fisherman_net_paise,
              COALESCE(SUM(sa.bonus_escrow_paise), 0)::text AS bonus_escrow_paise
       FROM auction.sale_allocations sa
       JOIN auction.lots l ON l.lot_id = sa.lot_id AND l.tenant_id = sa.tenant_id
       WHERE sa.tenant_id = $1 AND l.fisherman_id = $2`,
      [params.tenantId, params.fishermanId]
    ),
    db.query<Record<string, unknown>>(
      `SELECT pbi.item_id, pbi.batch_id, pb.batch_code, pbi.amount_paise::text AS amount_paise,
              pbi.item_status, pbi.item_utr, pb.status AS batch_status, pb.lifecycle_state,
              pb.created_at AS batch_created_at
       FROM ledger.payout_batch_items pbi
       JOIN ledger.payout_batches pb ON pb.batch_id = pbi.batch_id AND pb.tenant_id = pbi.tenant_id
       WHERE pbi.tenant_id = $1 AND (pbi.fisherman_id = $2 OR pbi.beneficiary_entity_id = $2)
       ORDER BY pb.created_at DESC, pbi.item_id DESC
       LIMIT 100`,
      [params.tenantId, params.fishermanId]
    ),
  ]);

  return {
    fisherman,
    vessels: vesselsRes.rows,
    lots: lotsRes.rows,
    allocations: allocsRes.rows,
    totals: totalsRes.rows[0] ?? {
      allocation_count: 0,
      gross_hammer_paise: '0',
      fisherman_net_paise: '0',
      bonus_escrow_paise: '0',
    },
    payoutItems: payoutItemsRes.rows,
  };
}

export async function fetchBuyerSummaryData(
  db: DbPort,
  params: {
    tenantId: string;
    buyerId: string;
    cursor?: { ts: string; id: string } | null | undefined;
    limitPlusOne: number;
  }
) {
  const buyerRes = await db.query<Record<string, unknown>>(
    `SELECT * FROM harbour.buyers WHERE tenant_id = $1 AND buyer_id = $2 LIMIT 1`,
    [params.tenantId, params.buyerId]
  );
  const buyer = buyerRes.rows[0] ?? null;
  if (!buyer) return null;

  const allocConds = ['sa.tenant_id = $1', 'sa.buyer_id = $2'];
  const allocVals: unknown[] = [params.tenantId, params.buyerId];
  if (params.cursor) {
    allocVals.push(params.cursor.ts, params.cursor.id);
    allocConds.push(`(sa.created_at, sa.allocation_id) < ($${allocVals.length - 1}, $${allocVals.length})`);
  }
  allocVals.push(params.limitPlusOne);

  const [allocsRes, totalsRes, receiptsRes, intentsRes] = await Promise.all([
    db.query<Record<string, unknown>>(
      `SELECT sa.*, l.lot_code, l.species_id, l.business_date
       FROM auction.sale_allocations sa
       JOIN auction.lots l ON l.lot_id = sa.lot_id AND l.tenant_id = sa.tenant_id
       WHERE ${allocConds.join(' AND ')}
       ORDER BY sa.created_at DESC, sa.allocation_id DESC
       LIMIT $${allocVals.length}`,
      allocVals
    ),
    db.query<{
      purchase_count: number;
      total_hammer_paise: string;
      total_payable_paise: string;
    }>(
      `SELECT COUNT(*)::int AS purchase_count,
              COALESCE(SUM(hammer_paise), 0)::text AS total_hammer_paise,
              COALESCE(SUM(buyer_payable_paise), 0)::text AS total_payable_paise
       FROM auction.sale_allocations
       WHERE tenant_id = $1 AND buyer_id = $2`,
      [params.tenantId, params.buyerId]
    ),
    db.query<Record<string, unknown>>(
      `SELECT * FROM ledger.buyer_receipts
       WHERE tenant_id = $1 AND buyer_id = $2
       ORDER BY created_at DESC
       LIMIT 100`,
      [params.tenantId, params.buyerId]
    ),
    db.query<Record<string, unknown>>(
      `SELECT intent_id, provider, channel, amount_paise::text AS amount_paise, status,
              provider_reference, provider_utr, created_at, captured_at
       FROM payments.payment_intents
       WHERE tenant_id = $1 AND buyer_id = $2
       ORDER BY created_at DESC
       LIMIT 50`,
      [params.tenantId, params.buyerId]
    ),
  ]);

  return {
    buyer,
    allocations: allocsRes.rows,
    totals: totalsRes.rows[0] ?? {
      purchase_count: 0,
      total_hammer_paise: '0',
      total_payable_paise: '0',
    },
    receipts: receiptsRes.rows,
    paymentIntents: intentsRes.rows,
  };
}
