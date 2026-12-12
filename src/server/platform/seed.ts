import type { DbPort } from '@server/ports/db.ts';
import { config } from '@server/config.ts';
import { GENESIS_PREV_HASH } from '@shared/domain/ledger-hash.ts';
import { ACT_16_2021_CITATIONS } from '@shared/contracts/statute.ts';
import { hashSupervisorPin } from '@server/platform/auth.ts';
import { allocateLotSale, signLotQrPayload } from '@server/platform/ledger-service.ts';
import {
  computeSensitiveBlindIndex,
  encryptSensitiveValue,
} from '@server/platform/crypto-envelope.ts';
import { maskBankAccountNumber, type BeneficiaryType } from '@shared/domain/bank-account.ts';
import {
  runSqlMigrations,
  verifySqlMigrations,
  type MigrationRecord,
} from '@server/modules/platform/index.ts';

export const DEMO_TENANT_ID = 'munambam-demo';
export { runSqlMigrations, verifySqlMigrations, type MigrationRecord };
export const runMigrations = runSqlMigrations;

export async function seedDemo(db: DbPort): Promise<void> {
  await seedDemoData(db);
}

export async function runMigrationsAndSeed(db: DbPort): Promise<void> {
  await runMigrations(db);
  if (config.NODE_ENV === 'production' && !config.DEMO_MODE) return;
  await seedDemo(db);
}

export async function seedDemoData(db: DbPort): Promise<void> {
  try {
    const tenantCheck = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM core.tenants WHERE tenant_id = $1`, [DEMO_TENANT_ID]);
    if (tenantCheck.rows.length > 0) {
      await seedVerifiedBeneficiaryBankAccountsIfMissing(db, DEMO_TENANT_ID);
      await seedMidMorningActivityIfMissing(db, DEMO_TENANT_ID);
      await seedAuditLogsIfEmpty(db, DEMO_TENANT_ID);
      await seedSessionHistoryIfEmpty(db, DEMO_TENANT_ID);
      return;
    }

    const tId = DEMO_TENANT_ID;
    await db.query(
      `INSERT INTO core.tenants (
        tenant_id, slug, short_code, name_en, name_ml, centre_type, floor_enforcement,
        active_policy_id, hms_account_id, coop_pool_account_id,
        harbouros_revenue_account_id, gst_payable_account_id
      ) VALUES ($1, $2, 'MUN', $3, $4, 'KERALA_HARBOUR', 'WARN', 'POL-MUN-V1', 'ACC-HMS-MUN', 'ACC-COOP-MUN', 'ACC-REV-HOS', 'ACC-GST-HOS')`,
      [tId, 'munambam-harbour', 'Munambam Fishing Harbour (HMS)', 'മുനമ്പം ഫിഷിംഗ് ഹാർബർ (HMS)']
    );

    await db.query(
      `INSERT INTO core.commission_policies (
        policy_id, tenant_id, version_num, commercial_mode, commission_bps,
        auctioneer_share_bps, hms_share_bps, fisher_bonus_share_bps, coop_share_bps,
        institutional_tech_share_bps, buyer_fee_bps, gst_rate_bps,
        notification_ref, legal_basis_ref, legal_signoff_ref, legal_signoff_date, effective_from
      ) VALUES (
        'POL-MUN-V1', $1, 1, 'FIXED_SAAS_ONLY', 500,
        2000, 2000, 4000, 2000,
        2000, 100, 1800,
        'GO(P) No. 18/2021/F&PD', $2, NULL, NULL, '2026-01-01'
      )`,
      [tId, ACT_16_2021_CITATIONS.HARBOUR_POLICY_LEGAL_BASIS]
    );

    await db.query(`INSERT INTO ledger.heads (tenant_id, last_entry_seq, last_row_hash) VALUES ($1, 0, $2)`, [tId, GENESIS_PREV_HASH]);

    const institutionalAccounts = [
      ['ACC-HMS-MUN', 'HMS_FUND', '2100-HMS', 'Munambam HMS Statutory 20% Fund', 'HMS-MUN'],
      ['ACC-COOP-MUN', 'COOP_SOCIETY_FUND', '2200-COOP', 'Primary Co-op Societies 20% Pool', 'SOC-MUN-01'],
      ['ACC-REV-HOS', 'HARBOUROS_REVENUE', '4000-HOS', 'HarbourOS Platform Revenue Account', 'HARBOUROS'],
      ['ACC-GST-HOS', 'GST_PAYABLE', '2400-GST', 'Output GST Payable (18% on Buyer Fee)', 'TAX-GST'],
      ['ACC-BANK-MUN', 'BANK_CLEARING', '1100-BANK', 'Munambam HMS Nodal Bank Clearing Account', 'HMS-MUN'],
    ] as const;

    for (const [accId, kind, code, name, owner] of institutionalAccounts) {
      await db.query(
        `INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise) VALUES ($1, $2, $3, $4, $5, $6, 0)`,
        [accId, tId, kind, code, name, owner]
      );
    }

    const users = [
      ['USR-WEIGH-01', '+919447000001', 'Sajeev K. (Weighing Operator)', 'WEIGHING_OPERATOR', '1234', null],
      ['USR-AUCT-01', '+919447000002', 'K. Balakrishnan Nair (Deputed Auctioneer)', 'LICENSED_AUCTIONEER', '1234', 'LIC-MUN-001'],
      ['USR-BUYER-01', '+919447000003', 'Ramesh Menon (Apex Marine Exports)', 'WHOLESALE_BUYER', '1234', 'BUY-01'],
      ['USR-FISHER-01', '+919447000004', 'Antony Varghese (St. Antony II Owner)', 'FISHERMAN_BOAT_OWNER', '1234', 'FSH-01'],
      ['USR-INSP-01', '+919447000005', 'Dr.lekshmi R. (Food Safety & Quality Inspector)', 'AUTHORIZED_INSPECTOR', '1234', null],
      ['USR-HADMIN-01', '+919447000006', 'Capt. Mathew Thomas (Harbour Secretary)', 'HARBOUR_ADMIN', '2468', null],
      ['USR-ACCT-01', '+919447000007', 'Deepa Krishnan (HMS Chief Accountant)', 'ACCOUNTANT', '3579', null],
      ['USR-SUPER-01', '+919447000008', 'Thejas R. (Platform Super Admin)', 'SUPER_ADMIN', '9999', null],
      ['USR-BUY-02', '+919447000099', 'Kochi Seafoods Buyer', 'WHOLESALE_BUYER', '1234', 'BUY-02'],
    ] as const;

    for (const [uId, phone, name, role, pin, refId] of users) {
      const pinHash = hashSupervisorPin(pin, 'a1b2c3d4e5f60718293a4b5c6d7e8f90');
      await db.query(
        `INSERT INTO core.users (user_id, tenant_id, phone_e164, full_name, role, pin_code, supervisor_pin_hash, entity_ref_id, is_active) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)`,
        [uId, tId, phone, name, role, pin, pinHash, refId]
      );
    }

    await db.query(
      `INSERT INTO harbour.coop_societies (society_id, tenant_id, name_en, name_ml, reg_no) VALUES
       ('SOC-MUN-01', $1, 'Munambam Matsya Thozhilali Co-op Society', 'മുനമ്പം മത്സ്യത്തൊഴിലാളി സഹകരണ സംഘം', 'KL-EKM-F-104'),
       ('SOC-VYP-02', $1, 'Vypin Coastal Fishermen Co-op Society', 'വൈപ്പിൻ തീരദേശ മത്സ്യത്തൊഴിലാളി സംഘം', 'KL-EKM-F-219')`,
      [tId]
    );

    const fishermen = [
      ['FSH-01', 'Antony Varghese', '+919447000004', 'KFWFB-EKM-8821', 'SOC-MUN-01'],
      ['FSH-02', 'Babu Karunakaran', '+919447000012', 'KFWFB-EKM-8845', 'SOC-MUN-01'],
      ['FSH-03', 'Xavier Joseph', '+919447000013', 'KFWFB-EKM-8902', 'SOC-VYP-02'],
      ['FSH-04', 'Shaji P.K.', '+919447000014', 'KFWFB-EKM-8950', 'SOC-VYP-02'],
    ] as const;

    for (const [fId, name, phone, wfNo, socId] of fishermen) {
      const payAcc = `ACC-FSH-PAY-${fId}`;
      const escAcc = `ACC-FSH-ESC-${fId}`;
      await db.query(
        `INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise) VALUES
         ($1, $3, 'FISHERMAN_PAYABLE', $4, $5, $6, 0),
         ($2, $3, 'FISHERMAN_BONUS_ESCROW', $7, $8, $6, 0)`,
        [payAcc, escAcc, tId, `2010-${fId}`, `${name} — Net Settlement Payable (95%)`, fId, `2300-${fId}`, `${name} — ${ACT_16_2021_CITATIONS.BONUS_ESCROW_LABEL}`]
      );
      await db.query(
        `INSERT INTO harbour.fishermen (fisherman_id, tenant_id, full_name, phone_e164, welfare_board_no, coop_society_id, payable_account_id, bonus_escrow_account_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [fId, tId, name, phone, wfNo, socId, payAcc, escAcc]
      );
    }

    const vessels = [
      ['VSL-01', 'IND-KL-07-MM-1104', 'St. Antony II', 'സെന്റ് ആന്റണി II', 'FSH-01', true, 'SOC-MUN-01', 'QR-VSL-1104'],
      ['VSL-02', 'IND-KL-07-MM-2048', 'Kadalamma', 'കടലമ്മ', 'FSH-02', false, null, 'QR-VSL-2048'],
      ['VSL-03', 'IND-KL-07-MM-3319', 'Sagar Rani', 'സാഗർ റാണി', 'FSH-03', false, null, 'QR-VSL-3319'],
      ['VSL-04', 'IND-KL-07-MM-4090', 'Vypin Star', 'വൈപ്പിൻ സ്റ്റാർ', 'FSH-04', true, 'SOC-VYP-02', 'QR-VSL-4090'],
    ] as const;

    for (const [vId, regNo, nameEn, nameMl, fId, hasLoan, loanSoc, qr] of vessels) {
      await db.query(
        `INSERT INTO harbour.vessels (vessel_id, tenant_id, registration_no, vessel_name_en, vessel_name_ml, owner_fisherman_id, has_active_society_loan, loan_coop_society_id, qr_token)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [vId, tId, regNo, nameEn, nameMl, fId, hasLoan, loanSoc, qr]
      );
    }

    const licences = [
      ['LIC-MUN-001', 'USR-AUCT-01', 'K. Balakrishnan Nair (Deputed - SOC-MUN-01)', 'KL-HMS-MUN-AUCT-2024-01', 'ACTIVE', '2024-04-01', '2028-03-31', 'SOC-MUN-01'],
      ['LIC-MUN-002', 'USR-AUCT-01', 'P. Sreedharan (Private Licensed)', 'KL-HMS-MUN-AUCT-2024-02', 'ACTIVE', '2024-04-01', '2027-12-31', null],
      ['LIC-MUN-003', 'USR-AUCT-01', 'M. Varghese (Expired Licence)', 'KL-HMS-MUN-AUCT-2022-09', 'EXPIRED', '2022-06-01', '2025-05-31', null],
    ] as const;

    for (const [lId, uId, name, licNo, status, vFrom, vUntil, depSoc] of licences) {
      const accId = `ACC-AUCT-${lId}`;
      await db.query(
        `INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise) VALUES ($1, $2, 'AUCTIONEER_PAYABLE', $3, $4, $5, 0)`,
        [accId, tId, `2150-${lId}`, `${name} — 20% Commission Account`, lId]
      );
      await db.query(
        `INSERT INTO harbour.auctioneer_licences (licence_id, tenant_id, auctioneer_user_id, auctioneer_name, licence_no, status, valid_from, valid_until, deputed_by_society_id, payable_account_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [lId, tId, uId, name, licNo, status, vFrom, vUntil, depSoc, accId]
      );
    }

    const buyers = [
      ['BUY-01', 'Apex Marine Exports Pvt Ltd', 101, '32AABCA8812K1Z5', 'MPEDA/KL/EXP/1092', 2_500_000_00n, 5_000_000_00n],
      ['BUY-02', 'Cochin Seafoods & Cold Chain', 104, '32AAECC2401M1Z2', 'MPEDA/KL/EXP/1148', 1_200_000_00n, 3_500_000_00n],
      ['BUY-03', 'Malabar Pelagic Traders', 108, '32AADCM9910P1Z9', null, 800_000_00n, 1_500_000_00n],
      ['BUY-04', 'Kochi Harbour Wholesale Syndicate', 112, '32AAFKH4412D1Z1', null, 450_000_00n, 1_000_000_00n],
      ['BUY-05', 'BlueWater EU Export House', 115, '32AABCB7721Q1Z8', 'MPEDA/KL/EXP/1205', 3_000_000_00n, 6_000_000_00n],
      ['BUY-06', 'Vembanad Local Market Supplies', 119, '32AACCV3310R1Z4', null, 150_000_00n, 250_000_00n],
    ] as const;

    for (const [bId, name, paddle, gstin, expReg, escrow, credit] of buyers) {
      const recAcc = `ACC-BUY-${bId}`;
      await db.query(
        `INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise) VALUES ($1, $2, 'BUYER_RECEIVABLE', $3, $4, $5, 0)`,
        [recAcc, tId, `1200-${bId}`, `${name} — Clearing Receivable`, bId]
      );
      await db.query(
        `INSERT INTO harbour.buyers (buyer_id, tenant_id, buyer_name, paddle_no, gstin, export_reg_no, escrow_balance_paise, approved_credit_paise, unsettled_payables_paise, active_holds_paise, receivable_account_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 0, $9)`,
        [bId, tId, name, paddle, gstin, expReg, escrow.toString(), credit.toString(), recAcc]
      );
    }

    const speciesList = [
      ['SPC-01', 'NEYMEEN', 'Seer Fish (King Mackerel)', 'നെയ്മീൻ (Neymeen)', 'Scomberomorus commerson', 680_00n, true],
      ['SPC-02', 'NARAN', 'Indian White Prawn', 'നാരൻ ചെമ്മീൻ (Naran Chemmeen)', 'Fenneropenaeus indicus', 520_00n, true],
      ['SPC-03', 'CHOORA', 'Yellowfin Tuna', 'ചൂര (Choora)', 'Thunnus albacares', 340_00n, true],
      ['SPC-04', 'KARIMEEN', 'Pearl Spot', 'കരിമീൻ (Karimeen)', 'Etroplus suratensis', 550_00n, false],
      ['SPC-05', 'AVOLI', 'Silver Pomfret', 'ആവോലി (Avoli)', 'Pampus argenteus', 720_00n, true],
      ['SPC-06', 'KOONTHAL', 'Indian Squid', 'കൂന്തൽ (Koonthal)', 'Uroteuthis duvaucelii', 290_00n, true],
      ['SPC-07', 'AYALA', 'Indian Mackerel', 'അയല (Ayala)', 'Rastrelliger kanagurta', 180_00n, false],
      ['SPC-08', 'MATHI', 'Indian Oil Sardine', 'മത്തി (Mathi)', 'Sardinella longiceps', 120_00n, false],
    ] as const;

    for (const [sId, code, nameEn, nameMl, sci, floorPaise, exp] of speciesList) {
      await db.query(
        `INSERT INTO harbour.species (species_id, tenant_id, code, name_en, name_ml, scientific_name, floor_price_paise_per_kg, export_eligible) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [sId, tId, code, nameEn, nameMl, sci, floorPaise.toString(), exp]
      );
    }

    const seedLots = [
      { lotId: 'LOT-2026-001', lotCode: 'MUN-261106-001', vesselId: 'VSL-01', fishermanId: 'FSH-01', speciesId: 'SPC-01', totalBoxes: 10, netGrams: 250_000n, coreTempC: 1.8, grade: 'A_EXPORT' as string | null, inspectedBy: 'USR-INSP-01' as string | null, status: 'OPEN_FOR_AUCTION', createdAt: '2026-11-06T05:15:00.000Z' },
      { lotId: 'LOT-2026-002', lotCode: 'MUN-261106-002', vesselId: 'VSL-02', fishermanId: 'FSH-02', speciesId: 'SPC-02', totalBoxes: 8, netGrams: 200_000n, coreTempC: 2.1, grade: 'A_EXPORT' as string | null, inspectedBy: 'USR-INSP-01' as string | null, status: 'OPEN_FOR_AUCTION', createdAt: '2026-11-06T05:25:00.000Z' },
      { lotId: 'LOT-2026-003', lotCode: 'MUN-261106-003', vesselId: 'VSL-03', fishermanId: 'FSH-03', speciesId: 'SPC-03', totalBoxes: 12, netGrams: 360_000n, coreTempC: 1.5, grade: 'A_EXPORT' as string | null, inspectedBy: 'USR-INSP-01' as string | null, status: 'OPEN_FOR_AUCTION', createdAt: '2026-11-06T05:40:00.000Z' },
      { lotId: 'LOT-2026-004', lotCode: 'MUN-261106-004', vesselId: 'VSL-02', fishermanId: 'FSH-02', speciesId: 'SPC-05', totalBoxes: 6, netGrams: 150_000n, coreTempC: 2.0, grade: null, inspectedBy: null, status: 'WEIGHED_PENDING_INSPECTION', createdAt: '2026-11-06T05:55:00.000Z' },
      { lotId: 'LOT-2026-005', lotCode: 'MUN-261106-005', vesselId: 'VSL-03', fishermanId: 'FSH-03', speciesId: 'SPC-08', totalBoxes: 5, netGrams: 125_000n, coreTempC: 9.4, grade: 'REJECTED_UNFIT' as string | null, inspectedBy: 'USR-INSP-01' as string | null, status: 'BLOCKED_UNFIT', createdAt: '2026-11-06T06:05:00.000Z' },
    ] as const;

    for (const l of seedLots) {
      const qrSig = signLotQrPayload(l.lotId, l.vesselId, l.netGrams, config.QR_HMAC_SECRET);
      await db.query(
        `INSERT INTO auction.lots (
          lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
          sale_unit_type, total_boxes, available_boxes, net_grams, available_grams,
          core_temp_c, inspection_grade, inspection_notes, inspected_by_user_id, weighed_by_user_id,
          weight_source, qr_signature, status, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, 'BOX', $7, $7, $8, $8, $9, $10, $11, $12, 'USR-WEIGH-01', 'MANUAL', $13, $14, $15)`,
        [
          l.lotId, tId, l.lotCode, l.vesselId, l.fishermanId, l.speciesId, l.totalBoxes, l.netGrams.toString(), l.coreTempC, l.grade,
          l.grade === null ? 'Weighed at dockside terminal; awaiting quality inspection' : l.grade === 'REJECTED_UNFIT' ? `Core temp > 8C & gill discoloration — rejected under ${ACT_16_2021_CITATIONS.QUALITY_INSPECTION_GATE}` : `Organoleptic & core temperature check passed (${ACT_16_2021_CITATIONS.QUALITY_INSPECTION_GATE})`,
          l.inspectedBy, qrSig, l.status, l.createdAt,
        ]
      );
    }

    const primaryFloorId = `FLR-${tId}-01`;
    await db.query(
      `INSERT INTO auction.floors (
        floor_id, tenant_id, floor_code, name_en, name_ml,
        active_lot_id, auction_mode, min_bid_increment_paise,
        dutch_start_price_paise, dutch_floor_price_paise, dutch_step_paise, dutch_interval_sec,
        is_active, created_at, updated_at
      ) VALUES ($1, $2, 'PIT-01', 'Main Auction Pit 1', 'പ്രധാന ലേല തട്ട് 1', 'LOT-2026-001', 'PHYSICAL_SHOUT', 1000, 78000, 68000, 1000, 3, true, '2026-11-06T05:00:00.000Z', '2026-11-06T05:00:00.000Z')
      ON CONFLICT (floor_id) DO NOTHING`,
      [primaryFloorId, tId]
    );

    await db.query(
      `INSERT INTO auction.sessions (
        session_id, tenant_id, floor_id, session_code, auction_mode, active_lot_id,
        leader_device_id, fencing_token, lease_expires_at,
        dutch_start_price_paise, dutch_floor_price_paise, status
      ) VALUES ('SES-MUN-MORNING-01', $1, $2, 'PIT-01-MORNING', 'PHYSICAL_SHOUT', 'LOT-2026-001', 'TAB-PIT-01', 10, '2026-12-31T23:59:59.000Z', 78000, 68000, 'OPEN')`,
      [tId, primaryFloorId]
    );

    const alloc1 = await allocateLotSale(db, {
      tenantId: tId, lotId: 'LOT-2026-001', sessionId: 'SES-MUN-MORNING-01', auctionMode: 'PHYSICAL_SHOUT',
      auctioneerLicenceId: 'LIC-MUN-001', buyerId: 'BUY-01', boxesRequested: 4, pricePerKgPaise: 740_00n,
      idempotencyKey: 'SEED-ALLOC-001', fencingToken: 10, nowIso: '2026-11-06T05:30:00.000Z',
    });

    await db.query(
      `INSERT INTO auction.live_floor_bids (
        bid_id, tenant_id, floor_id, lot_id, buyer_id, paddle_no, buyer_name,
        boxes_requested, price_per_kg_paise, hold_paise, status,
        submitted_by_user_id, submitted_by_name, created_at
      ) VALUES (
        'BID-SEED-002', $1, $2, 'LOT-2026-002', 'BUY-02', 204, 'Malabar Cold Chain Pvt Ltd',
        8, 55000, 0, 'ACTIVE', 'USR-BUYER-01', 'Seeded Remote Bid', '2026-11-06T05:37:30.000Z'
      ) ON CONFLICT (bid_id) DO NOTHING`,
      [tId, primaryFloorId]
    );

    const alloc2 = await allocateLotSale(db, {
      tenantId: tId, lotId: 'LOT-2026-002', sessionId: 'SES-MUN-MORNING-01', auctionMode: 'HYBRID_REMOTE',
      auctioneerLicenceId: 'LIC-MUN-002', buyerId: 'BUY-02', boxesRequested: 8, pricePerKgPaise: 550_00n,
      idempotencyKey: 'SEED-ALLOC-002', fencingToken: 10, nowIso: '2026-11-06T05:38:00.000Z',
    });

    await db.query(
      `INSERT INTO ledger.reversal_requests (
        reversal_id, tenant_id, original_journal_id, reason_note,
        requested_by_user_id, requested_by_name, status, created_at
      ) VALUES ('REV-REQ-001', $1, $2, 'Paddle number keystroke correction requested by Pit Clerk (requires Harbour Admin second key)', 'USR-ACCT-01', 'Deepa Krishnan (Accountant)', 'PENDING_SECOND_APPROVAL', '2026-11-06T06:10:00.000Z')`,
      [tId, alloc1.journalId]
    );

    await db.query(
      `INSERT INTO ledger.payout_batches (
        batch_id, tenant_id, batch_code, beneficiary_kind,
        total_amount_paise, item_count, status, bank_utr, reconciled_at, created_at
      ) VALUES ('BATCH-20261106-01', $1, 'MUN-PAY-20261106-01', 'FISHERMAN_NET_SETTLEMENT', 17480000, 2, 'GENERATED_CSV', NULL, NULL, '2026-11-06T06:15:00.000Z')`,
      [tId]
    );

    await seedVerifiedBeneficiaryBankAccountsIfMissing(db, tId);

    // Ensure seeded demo payout batch has persisted verified items so server-side payout file download works
    await db.query(
      `INSERT INTO ledger.payout_batch_items (
        item_id, batch_id, tenant_id, fisherman_id, beneficiary_type, beneficiary_entity_id,
        bank_account_id, account_id, amount_paise, item_status
      ) VALUES
        ('PBI-SEED-01', 'BATCH-20261106-01', $1, 'FSH-01', 'FISHERMAN', 'FSH-01', 'BNK-SEED-FSH-01', 'ACC-FSH-PAY-FSH-01', 7030000, 'PENDING'),
        ('PBI-SEED-02', 'BATCH-20261106-01', $1, 'FSH-02', 'FISHERMAN', 'FSH-02', 'BNK-SEED-FSH-02', 'ACC-FSH-PAY-FSH-02', 10450000, 'PENDING')
      ON CONFLICT (item_id) DO NOTHING`,
      [tId]
    );

    await seedMidMorningActivityIfMissing(db, tId);
    await seedAuditLogsIfEmpty(db, tId, {
      alloc1Id: alloc1.allocationId,
      alloc2Id: alloc2.allocationId,
      alloc1JournalId: alloc1.journalId,
    });
    await seedSessionHistoryIfEmpty(db, tId);
    await seedPhase4DefaultsIfMissing(db, tId);
  } finally {
    await db.query(`SELECT set_config('app.tenant_id', '', false)`);
  }
}

async function seedVerifiedBeneficiaryBankAccountsIfMissing(
  db: DbPort,
  tId: string
): Promise<void> {
  const seedAccounts: ReadonlyArray<
    readonly [string, BeneficiaryType, string, string, string, string, string]
  > = [
    ['BNK-SEED-FSH-01', 'FISHERMAN', 'FSH-01', 'Antony Varghese', 'FDRL0001204', '12040100148291', 'Federal Bank'],
    ['BNK-SEED-FSH-02', 'FISHERMAN', 'FSH-02', 'Babu Karunakaran', 'SBIN0007841', '308419204118', 'State Bank of India'],
    ['BNK-SEED-FSH-03', 'FISHERMAN', 'FSH-03', 'Xavier Joseph', 'FDRL0001204', '12040100291044', 'Federal Bank'],
    ['BNK-SEED-FSH-04', 'FISHERMAN', 'FSH-04', 'Shaji P.K.', 'CNRB0001822', '1822101049210', 'Canara Bank'],
    ['BNK-SEED-AUCT-01', 'AUCTIONEER', 'LIC-MUN-001', 'K. Balakrishnan Nair', 'FDRL0001204', '12040200081122', 'Federal Bank'],
    ['BNK-SEED-AUCT-02', 'AUCTIONEER', 'LIC-MUN-002', 'P. Sreedharan', 'SBIN0007841', '308419208841', 'State Bank of India'],
    ['BNK-SEED-HMS-01', 'HMS', 'HMS-MUN', 'Munambam Harbour Management Society', 'FDRL0001204', '12040200001001', 'Federal Bank'],
    ['BNK-SEED-COOP-01', 'COOP', 'SOC-MUN-01', 'Munambam Matsya Thozhilali Co-op Society', 'KLGB0040112', '40112101004821', 'Kerala Gramin Bank'],
  ];

  const nowIso = '2026-11-06T05:00:00.000Z';
  for (const [bankAccId, bType, entityId, holder, ifsc, acctNo, bankName] of seedAccounts) {
    const aad = `${tId}:${bankAccId}`;
    const cipher = encryptSensitiveValue(acctNo, config.APP_ENCRYPTION_KEY, aad);
    const masked = maskBankAccountNumber(acctNo);
    const blindHash = computeSensitiveBlindIndex(`${ifsc}:${acctNo}`, config.APP_ENCRYPTION_KEY);
    await db.query(
      `INSERT INTO harbour.beneficiary_bank_accounts (
        bank_account_id, tenant_id, beneficiary_type, beneficiary_entity_id,
        holder_name, ifsc_code, account_number_ciphertext, account_number_masked,
        account_number_hash, bank_name, branch_name, verification_status,
        verification_method, verified_at, primary_verified_by_user_id, primary_verified_at,
        secondary_verified_by_user_id, secondary_verified_at, verification_notes,
        is_active, created_by_user_id, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4,
        $5, $6, $7, $8,
        $9, $10, 'Munambam Branch', 'VERIFIED',
        'DUAL_OPERATOR_MANUAL', $11, 'USR-ACCT-01', $11,
        'USR-HADMIN-01', $11, 'Seeded verified harbour bank account',
        true, 'USR-ACCT-01', $11, $11
      ) ON CONFLICT (bank_account_id) DO NOTHING`,
      [bankAccId, tId, bType, entityId, holder, ifsc, cipher, masked, blindHash, bankName, nowIso]
    );
  }
}

async function seedMidMorningActivityIfMissing(db: DbPort, tId: string): Promise<void> {
  const existing = await db.query<{ lot_id: string }>(
    `SELECT lot_id FROM auction.lots WHERE tenant_id = $1 AND lot_id = 'LOT-2026-006'`,
    [tId]
  );
  if (existing.rows.length > 0) return;

  const extraLots = [
    { lotId: 'LOT-2026-006', lotCode: 'MUN-261106-006', vesselId: 'VSL-01', fishermanId: 'FSH-01', speciesId: 'SPC-03', totalBoxes: 10, netGrams: 300_000n, coreTempC: 1.4, grade: 'A_EXPORT', inspectedBy: 'USR-INSP-01', status: 'OPEN_FOR_AUCTION', createdAt: '2026-11-06T05:18:00.000Z' },
    { lotId: 'LOT-2026-007', lotCode: 'MUN-261106-007', vesselId: 'VSL-02', fishermanId: 'FSH-02', speciesId: 'SPC-04', totalBoxes: 5, netGrams: 100_000n, coreTempC: 1.9, grade: 'A_EXPORT', inspectedBy: 'USR-INSP-01', status: 'OPEN_FOR_AUCTION', createdAt: '2026-11-06T05:22:00.000Z' },
    { lotId: 'LOT-2026-008', lotCode: 'MUN-261106-008', vesselId: 'VSL-02', fishermanId: 'FSH-02', speciesId: 'SPC-05', totalBoxes: 10, netGrams: 250_000n, coreTempC: 1.6, grade: 'A_EXPORT', inspectedBy: 'USR-INSP-01', status: 'OPEN_FOR_AUCTION', createdAt: '2026-11-06T05:28:00.000Z' },
    { lotId: 'LOT-2026-009', lotCode: 'MUN-261106-009', vesselId: 'VSL-03', fishermanId: 'FSH-03', speciesId: 'SPC-06', totalBoxes: 8, netGrams: 200_000n, coreTempC: 2.0, grade: 'A_EXPORT', inspectedBy: 'USR-INSP-01', status: 'OPEN_FOR_AUCTION', createdAt: '2026-11-06T05:34:00.000Z' },
    { lotId: 'LOT-2026-010', lotCode: 'MUN-261106-010', vesselId: 'VSL-03', fishermanId: 'FSH-03', speciesId: 'SPC-07', totalBoxes: 16, netGrams: 400_000n, coreTempC: 2.3, grade: 'A_DOMESTIC', inspectedBy: 'USR-INSP-01', status: 'OPEN_FOR_AUCTION', createdAt: '2026-11-06T05:44:00.000Z' },
  ] as const;

  for (const l of extraLots) {
    const qrSig = signLotQrPayload(l.lotId, l.vesselId, l.netGrams, config.QR_HMAC_SECRET);
    await db.query(
      `INSERT INTO auction.lots (
        lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
        sale_unit_type, total_boxes, available_boxes, net_grams, available_grams,
        core_temp_c, inspection_grade, inspection_notes, inspected_by_user_id, weighed_by_user_id,
        weight_source, qr_signature, status, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, 'BOX', $7, $7, $8, $8, $9, $10, $11, $12, 'USR-WEIGH-01', 'BLE_SCALE', $13, $14, $15)
      ON CONFLICT (lot_id) DO NOTHING`,
      [
        l.lotId, tId, l.lotCode, l.vesselId, l.fishermanId, l.speciesId, l.totalBoxes, l.netGrams.toString(), l.coreTempC, l.grade,
        `Organoleptic & core temperature check passed (${ACT_16_2021_CITATIONS.QUALITY_INSPECTION_GATE})`,
        l.inspectedBy, qrSig, l.status, l.createdAt,
      ]
    );
  }

  const sessionRes = await db.query<{ fencing_token: number }>(
    `SELECT fencing_token FROM auction.sessions WHERE tenant_id = $1 AND session_id = 'SES-MUN-MORNING-01'`,
    [tId]
  );
  const fencingToken = sessionRes.rows[0]?.fencing_token ?? 10;

  const extraAllocations = [
    { lotId: 'LOT-2026-006', auctionMode: 'PHYSICAL_SHOUT' as const, licenceId: 'LIC-MUN-001', buyerId: 'BUY-05', boxes: 10, pricePerKgPaise: 375_00n, key: 'SEED-ALLOC-003', at: '2026-11-06T05:42:00.000Z' },
    { lotId: 'LOT-2026-007', auctionMode: 'HYBRID_REMOTE' as const, licenceId: 'LIC-MUN-002', buyerId: 'BUY-04', boxes: 5, pricePerKgPaise: 610_00n, key: 'SEED-ALLOC-004', at: '2026-11-06T05:46:00.000Z' },
    { lotId: 'LOT-2026-008', auctionMode: 'PHYSICAL_SHOUT' as const, licenceId: 'LIC-MUN-001', buyerId: 'BUY-01', boxes: 6, pricePerKgPaise: 785_00n, key: 'SEED-ALLOC-005', at: '2026-11-06T05:51:00.000Z' },
    { lotId: 'LOT-2026-009', auctionMode: 'HYBRID_REMOTE' as const, licenceId: 'LIC-MUN-002', buyerId: 'BUY-03', boxes: 8, pricePerKgPaise: 315_00n, key: 'SEED-ALLOC-006', at: '2026-11-06T05:58:00.000Z' },
    { lotId: 'LOT-2026-010', auctionMode: 'PHYSICAL_SHOUT' as const, licenceId: 'LIC-MUN-001', buyerId: 'BUY-06', boxes: 10, pricePerKgPaise: 195_00n, key: 'SEED-ALLOC-007', at: '2026-11-06T06:04:00.000Z' },
  ];

  const primaryFloorId = `FLR-${tId}-01`;
  for (const a of extraAllocations) {
    if (a.auctionMode === 'HYBRID_REMOTE') {
      await db.query(
        `INSERT INTO auction.live_floor_bids (
          bid_id, tenant_id, floor_id, lot_id, buyer_id, paddle_no, buyer_name,
          boxes_requested, price_per_kg_paise, hold_paise, status,
          submitted_by_user_id, submitted_by_name, created_at
        )
        SELECT $1, $2, $3, $4, b.buyer_id, b.paddle_no, b.buyer_name,
               $5, $6, 0, 'ACTIVE', 'USR-BUYER-01', 'Seeded Remote Bid', $7
        FROM harbour.buyers b
        WHERE b.tenant_id = $2 AND b.buyer_id = $8
        ON CONFLICT (bid_id) DO NOTHING`,
        [`BID-${a.key}`, tId, primaryFloorId, a.lotId, a.boxes, a.pricePerKgPaise.toString(), a.at, a.buyerId]
      );
    }
    await allocateLotSale(db, {
      tenantId: tId,
      lotId: a.lotId,
      sessionId: 'SES-MUN-MORNING-01',
      auctionMode: a.auctionMode,
      auctioneerLicenceId: a.licenceId,
      buyerId: a.buyerId,
      boxesRequested: a.boxes,
      pricePerKgPaise: a.pricePerKgPaise,
      idempotencyKey: a.key,
      fencingToken,
      nowIso: a.at,
    });
  }

  await db.query(
    `INSERT INTO ledger.payout_batches (
      batch_id, tenant_id, batch_code, beneficiary_kind,
      total_amount_paise, item_count, status, bank_utr, reconciled_at, created_at
    ) VALUES (
      'BATCH-20261106-00', $1, 'MUN-PAY-20261106-00', 'FISHERMAN_NET_SETTLEMENT',
      38285000, 5, 'RECONCILED_UTR', 'HDFCN261106088412', '2026-11-06T06:08:00.000Z', '2026-11-06T06:05:00.000Z'
    ) ON CONFLICT (batch_id) DO NOTHING`,
    [tId]
  );
}

async function seedAuditLogsIfEmpty(
  db: DbPort,
  tenantId: string,
  refs?: { alloc1Id: string; alloc2Id: string; alloc1JournalId: string }
): Promise<void> {
  const existing = await db.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM core.audit_logs WHERE tenant_id = $1`, [tenantId]);
  if ((existing.rows[0]?.cnt ?? 0) > 0) return;

  const alloc1Id = refs?.alloc1Id ?? 'ALC-MUN-261106-001-1';
  const alloc2Id = refs?.alloc2Id ?? 'ALC-MUN-261106-002-1';
  const alloc1JournalId = refs?.alloc1JournalId ?? 'JRN-ALLOC-MUN-261106-001-1';

  const seedAudits = [
    ['AUD-20261106-001', tenantId, 'USR-WEIGH-01', 'WEIGHING_OPERATOR', 'LOT_WEIGHED_AND_TAGGED', 'LOT', 'LOT-2026-001', JSON.stringify({ actorName: 'Sajeev K. (Weighing Operator)', lotCode: 'MUN-261106-001', vesselId: 'VSL-01', netGrams: '250000', weightSource: 'BLE_SCALE' }), '2026-11-06T05:15:12.000Z'],
    ['AUD-20261106-002', tenantId, 'USR-AUCT-01', 'LICENSED_AUCTIONEER', 'LOT_ALLOCATED_AND_CLEARED', 'ALLOCATION', alloc1Id, JSON.stringify({ actorName: 'K. Balakrishnan Nair (Deputed Auctioneer)', lotId: 'LOT-2026-001', buyerId: 'BUY-01', hammerPaise: '7400000', societyLoanRouted: true }), '2026-11-06T05:30:05.000Z'],
    ['AUD-20261106-003', tenantId, 'USR-AUCT-01', 'LICENSED_AUCTIONEER', 'LOT_ALLOCATED_AND_CLEARED', 'ALLOCATION', alloc2Id, JSON.stringify({ actorName: 'P. Sreedharan (Private Licensed)', lotId: 'LOT-2026-002', buyerId: 'BUY-02', hammerPaise: '11000000', auctionMode: 'HYBRID_REMOTE' }), '2026-11-06T05:38:04.000Z'],
    ['AUD-20261106-004', tenantId, 'USR-INSP-01', 'AUTHORIZED_INSPECTOR', 'QUALITY_INSPECTION_REJECTED_S21', 'LOT', 'LOT-2026-005', JSON.stringify({ actorName: 'Dr. Lekshmi R. (Food Safety & Quality Inspector)', grade: 'REJECTED_UNFIT', coreTempC: 9.4, statutoryRef: ACT_16_2021_CITATIONS.QUALITY_INSPECTION_GATE }), '2026-11-06T06:05:22.000Z'],
    ['AUD-20261106-005', tenantId, 'USR-ACCT-01', 'ACCOUNTANT', 'REVERSAL_REQUESTED_KEY1', 'REVERSAL', 'REV-REQ-001', JSON.stringify({ actorName: 'Deepa Krishnan (HMS Chief Accountant)', originalJournalId: alloc1JournalId, reason: 'Paddle number keystroke correction requested by Pit Clerk' }), '2026-11-06T06:10:00.000Z'],
    ['AUD-20261106-006', tenantId, 'USR-HADMIN-01', 'HARBOUR_ADMIN', 'FLOOR_SCHEDULE_VERIFIED_S19', 'SPECIES', 'SPC-01', JSON.stringify({ actorName: 'Capt. Mathew Thomas (Harbour Secretary)', floorEnforcement: 'WARN', floorPricePaisePerKg: '68000' }), '2026-11-06T06:12:30.000Z'],
    ['AUD-20261106-007', tenantId, 'USR-ACCT-01', 'ACCOUNTANT', 'PAYOUT_BATCH_GENERATED', 'PAYOUT_BATCH', 'BATCH-20261106-01', JSON.stringify({ actorName: 'Deepa Krishnan (HMS Chief Accountant)', batchCode: 'MUN-PAY-20261106-01', totalAmountPaise: '17480000' }), '2026-11-06T06:15:00.000Z'],
    [
      'AUD-20261105-UTR-02', tenantId, 'USR-ACCT-01', 'ACCOUNTANT', 'PAYOUT_BATCH_BULK_UTR_RECONCILED', 'PAYOUT_BATCH', 'BULK-2-BATCHES',
      JSON.stringify({
        actorName: 'Deepa Krishnan (HMS Chief Accountant)', sourceLabel: 'FederalBank-Nodal-Evening-261105.csv', reconciledCount: 2, totalRowsParsed: 2, invalidOrUnmatchedCount: 0,
        reconciled: [
          { batchId: 'BATCH-20261105-02', batchCode: 'MUN-PAY-20261105-02', status: 'RECONCILED_UTR', bankUtr: 'FDRL261105884201' },
          { batchId: 'BATCH-20261105-03', batchCode: 'MUN-PAY-20261105-03', status: 'RECONCILED_UTR', bankUtr: 'FDRL261105884202' },
        ],
      }),
      '2026-11-05T18:42:10.000Z',
    ],
    [
      'AUD-20261105-UTR-01', tenantId, 'USR-ACCT-01', 'ACCOUNTANT', 'PAYOUT_BATCH_BULK_UTR_RECONCILED', 'PAYOUT_BATCH', 'BULK-1-BATCHES',
      JSON.stringify({
        actorName: 'Deepa Krishnan (HMS Chief Accountant)', sourceLabel: 'SBI-Nodal-Morning-261105.csv', reconciledCount: 1, totalRowsParsed: 2, invalidOrUnmatchedCount: 1,
        reconciled: [{ batchId: 'BATCH-20261105-01', batchCode: 'MUN-PAY-20261105-01', status: 'RECONCILED_UTR', bankUtr: 'SBIN000261105719' }],
        invalidItems: [{ batchCode: 'MUN-PAY-20261105-02', batchId: 'BATCH-20261105-02', bankUtr: 'SB09', status: 'INVALID_UTR', reason: 'Bank UTR must be at least 6 characters (received 4 chars)' }],
      }),
      '2026-11-05T11:20:45.000Z',
    ],
  ] as const;

  for (const [audId, tIdVal, actorId, role, actionCode, targetType, targetId, detailsJson, createdAt] of seedAudits) {
    await db.query(
      `INSERT INTO core.audit_logs (audit_id, tenant_id, actor_user_id, actor_role, action_code, target_type, target_id, details_json, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [audId, tIdVal, actorId, role, actionCode, targetType, targetId, detailsJson, createdAt]
    );
  }
}

async function seedSessionHistoryIfEmpty(db: DbPort, tenantId: string): Promise<void> {
  const existing = await db.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM core.audit_logs WHERE tenant_id = $1 AND action_code = 'USER_SESSION_LOGIN'`,
    [tenantId]
  );
  type SessTuple = readonly [string, string, string, string, string, string, string, string, string];
  const seedSessions: ReadonlyArray<SessTuple> = [
    ['AUD-SESS-SEED-001', 'USR-HADMIN-01', 'HARBOUR_ADMIN', '2026-11-26T05:12:08.000Z', 'Munambam Harbour Office, Kochi, KL', 'Munambam Harbour Office, Kochi, KL', '103.42.88.14', 'OTP_SMS', 'Chrome · macOS'],
    ['AUD-SESS-SEED-002', 'USR-HADMIN-01', 'HARBOUR_ADMIN', '2026-11-25T16:40:22.000Z', 'Ernakulam Fisheries Directorate, Kochi, KL', 'Munambam Harbour Office, Kochi, KL', '103.42.89.51', 'OTP_SMS', 'Safari · iOS'],
    ['AUD-SESS-SEED-003', 'USR-HADMIN-01', 'HARBOUR_ADMIN', '2026-11-25T05:05:19.000Z', 'Munambam Harbour Office, Kochi, KL', 'Munambam Harbour Office, Kochi, KL', '103.42.88.14', 'OTP_SMS', 'Chrome · macOS'],
    ['AUD-SESS-SEED-004', 'USR-HADMIN-01', 'HARBOUR_ADMIN', '2026-11-24T05:18:44.000Z', 'Munambam Harbour Office, Kochi, KL', 'Munambam Harbour Office, Kochi, KL', '103.42.88.14', 'OTP_SMS', 'Chrome · macOS'],
    ['AUD-SESS-SEED-005', 'USR-HADMIN-01', 'HARBOUR_ADMIN', '2026-11-23T11:26:10.000Z', 'Vypin Coastal Jetty Desk, Kochi, KL', 'Munambam Harbour Office, Kochi, KL', '103.42.91.102', 'OTP_SMS', 'Chrome · Android'],
    ['AUD-SESS-SEED-006', 'USR-HADMIN-01', 'HARBOUR_ADMIN', '2026-11-23T04:58:03.000Z', 'Munambam Harbour Office, Kochi, KL', 'Munambam Harbour Office, Kochi, KL', '103.42.88.14', 'OTP_SMS', 'Chrome · macOS'],
    ['AUD-SESS-SEED-007', 'USR-HADMIN-01', 'HARBOUR_ADMIN', '2026-11-22T05:22:51.000Z', 'Munambam Harbour Office, Kochi, KL', 'Munambam Harbour Office, Kochi, KL', '103.42.88.14', 'OTP_SMS', 'Chrome · macOS'],
    ['AUD-SESS-SEED-008', 'USR-HADMIN-01', 'HARBOUR_ADMIN', '2026-11-21T05:14:37.000Z', 'Munambam Harbour Office, Kochi, KL', 'Munambam Harbour Office, Kochi, KL', '103.42.88.14', 'OTP_SMS', 'Edge · Windows'],
    ['AUD-SESS-SEED-009', 'USR-HADMIN-01', 'HARBOUR_ADMIN', '2026-11-20T05:09:15.000Z', 'North Paravur HMS Annex, Kochi, KL', 'Munambam Harbour Office, Kochi, KL', '103.42.90.28', 'OTP_SMS', 'Chrome · macOS'],
    ['AUD-SESS-SEED-010', 'USR-ACCT-01', 'ACCOUNTANT', '2026-11-26T06:02:11.000Z', 'Munambam HMS Accounts Wing, Kochi, KL', 'Munambam HMS Accounts Wing, Kochi, KL', '103.42.88.19', 'OTP_SMS', 'Edge · Windows'],
    ['AUD-SESS-SEED-011', 'USR-ACCT-01', 'ACCOUNTANT', '2026-11-25T17:15:40.000Z', 'Federal Bank Nodal Desk, Aluva, KL', 'Munambam HMS Accounts Wing, Kochi, KL', '103.42.94.62', 'OTP_SMS', 'Chrome · Windows'],
    ['AUD-SESS-SEED-012', 'USR-ACCT-01', 'ACCOUNTANT', '2026-11-25T05:54:02.000Z', 'Munambam HMS Accounts Wing, Kochi, KL', 'Munambam HMS Accounts Wing, Kochi, KL', '103.42.88.19', 'OTP_SMS', 'Edge · Windows'],
    ['AUD-SESS-SEED-013', 'USR-WEIGH-01', 'WEIGHING_OPERATOR', '2026-11-26T04:41:09.000Z', 'Quay Terminal #2, Munambam, KL', 'Quay Terminal #2, Munambam, KL', '10.14.2.104', 'OTP_SMS', 'Chrome · Android'],
    ['AUD-SESS-SEED-014', 'USR-WEIGH-01', 'WEIGHING_OPERATOR', '2026-11-25T04:36:55.000Z', 'Quay Terminal #2, Munambam, KL', 'Quay Terminal #2, Munambam, KL', '10.14.2.104', 'OTP_SMS', 'Chrome · Android'],
    ['AUD-SESS-SEED-015', 'USR-AUCT-01', 'LICENSED_AUCTIONEER', '2026-11-26T05:24:31.000Z', 'Main Auction Hall Pit A, Munambam, KL', 'Main Auction Hall Pit A, Munambam, KL', '10.14.3.22', 'OTP_SMS', 'Safari · iOS'],
    ['AUD-SESS-SEED-016', 'USR-AUCT-01', 'LICENSED_AUCTIONEER', '2026-11-25T05:19:48.000Z', 'Main Auction Hall Pit A, Munambam, KL', 'Main Auction Hall Pit A, Munambam, KL', '10.14.3.22', 'OTP_SMS', 'Safari · iOS'],
    ['AUD-SESS-SEED-017', 'USR-INSP-01', 'AUTHORIZED_INSPECTOR', '2026-11-26T05:08:17.000Z', 'Cold-Chain QC Lab, Munambam, KL', 'Cold-Chain QC Lab, Munambam, KL', '10.14.4.18', 'OTP_SMS', 'Chrome · Android'],
    ['AUD-SESS-SEED-018', 'USR-INSP-01', 'AUTHORIZED_INSPECTOR', '2026-11-25T05:11:29.000Z', 'Cold-Chain QC Lab, Munambam, KL', 'Cold-Chain QC Lab, Munambam, KL', '10.14.4.18', 'OTP_SMS', 'Chrome · Android'],
    ['AUD-SESS-SEED-019', 'USR-SUPER-01', 'SUPER_ADMIN', '2026-11-26T08:10:04.000Z', 'Kochi Governance NOC, Ernakulam, KL', 'Kochi Governance NOC, Ernakulam, KL', '103.42.88.5', 'OTP_SMS', 'Chrome · macOS'],
    ['AUD-SESS-SEED-020', 'USR-SUPER-01', 'SUPER_ADMIN', '2026-11-25T09:42:18.000Z', 'Beypore Harbour Inspection, Kozhikode, KL', 'Kochi Governance NOC, Ernakulam, KL', '103.42.96.41', 'TENANT_SWITCH', 'Chrome · macOS'],
    ['AUD-SESS-SEED-021', 'USR-SUPER-01', 'SUPER_ADMIN', '2026-11-24T07:55:12.000Z', 'Kochi Governance NOC, Ernakulam, KL', 'Kochi Governance NOC, Ernakulam, KL', '103.42.88.5', 'OTP_SMS', 'Chrome · macOS'],
  ];
  const anomalySessions: ReadonlyArray<SessTuple> = [
    ['AUD-SESS-ANOM-001', 'USR-HADMIN-01', 'HARBOUR_ADMIN', '2026-11-26T22:18:04.000Z', 'Mumbai Port Proxy, Mumbai, MH', 'Munambam Harbour Office, Kochi, KL', '49.36.118.42', 'OTP_SMS', 'Chrome · Windows'],
    ['AUD-SESS-ANOM-002', 'USR-HADMIN-01', 'HARBOUR_ADMIN', '2026-11-26T14:05:33.000Z', 'Singapore Maritime Relay, Singapore, SG', 'Munambam Harbour Office, Kochi, KL', '18.141.92.74', 'OTP_SMS', 'Firefox · Linux'],
    ['AUD-SESS-ANOM-003', 'USR-SUPER-01', 'SUPER_ADMIN', '2026-11-26T21:44:12.000Z', 'Bengaluru Cloud VPN, Bengaluru, KA', 'Kochi Governance NOC, Ernakulam, KL', '106.51.78.210', 'OTP_SMS', 'Chrome · macOS'],
    ['AUD-SESS-ANOM-004', 'USR-SUPER-01', 'SUPER_ADMIN', '2026-11-26T11:29:50.000Z', 'Dubai Maritime Exchange, Dubai, UAE', 'Kochi Governance NOC, Ernakulam, KL', '94.200.144.18', 'OTP_SMS', 'Safari · iOS'],
    ['AUD-SESS-ANOM-005', 'USR-ACCT-01', 'ACCOUNTANT', '2026-11-26T19:12:45.000Z', 'Chennai Clearing Gateway, Chennai, TN', 'Munambam HMS Accounts Wing, Kochi, KL', '117.193.204.66', 'OTP_SMS', 'Edge · Windows'],
  ];
  const rowsToInsert = (existing.rows[0]?.cnt ?? 0) > 0 ? anomalySessions : [...seedSessions, ...anomalySessions];
  for (const [auditId, userId, role, loginAt, location, lastKnownLocation, ipAddress, authMethod, deviceLabel] of rowsToInsert) {
    await db.query(
      `INSERT INTO core.audit_logs (audit_id, tenant_id, actor_user_id, actor_role, action_code, target_type, target_id, details_json, created_at)
       VALUES ($1, $2, $3, $4, 'USER_SESSION_LOGIN', 'SESSION', $5, $6, $7) ON CONFLICT (audit_id) DO NOTHING`,
      [auditId, tenantId, userId, role, userId, JSON.stringify({ loginAt, location, lastKnownLocation, ipAddress, authMethod, deviceLabel }), loginAt]
    );
  }
}

async function seedPhase4DefaultsIfMissing(db: DbPort, tenantId: string): Promise<void> {
  const nowIso = '2026-11-06T05:00:00.000Z';
  await db.query(
    `UPDATE core.tenants SET gstin = COALESCE(gstin, '32AAATM1204F1Z2'), state_code = COALESCE(state_code, '32'),
     legal_name = COALESCE(legal_name, 'Munambam Harbour Management Society (HMS)'),
     registered_address = COALESCE(registered_address, 'Munambam Fishing Harbour, Vypin, Ernakulam, Kerala 683515') WHERE tenant_id = $1`,
    [tenantId]
  );
  const dltTemplates: ReadonlyArray<readonly [string, string, 'SMS' | 'WHATSAPP', 'en' | 'ml', string, string, boolean, string, string]> = [
    ['NTPL-SEED-OTP-EN', 'OTP_LOGIN', 'SMS', 'en', config.MSG91_OTP_TEMPLATE_ID, config.MSG91_SENDER_ID, false, 'HarbourOS Login OTP: {{otpCode}}. Valid for 5 minutes. Do not share.', '["otpCode"]'],
    ['NTPL-SEED-OTP-ML', 'OTP_LOGIN', 'SMS', 'ml', config.MSG91_OTP_TEMPLATE_ID, config.MSG91_SENDER_ID, true, 'HarbourOS ലോഗിൻ OTP: {{otpCode}}. 5 മിനിറ്റിനുള്ളിൽ ഉപയോഗിക്കുക.', '["otpCode"]'],
    ['NTPL-SEED-LOT-EN', 'LOT_SOLD', 'SMS', 'en', config.MSG91_LOT_SOLD_TEMPLATE_ID, config.MSG91_SENDER_ID, false, 'HarbourOS: Lot {{lotCode}} ({{boxes}} boxes) sold. Fisherman net (95%): INR {{netRupees}}.', '["lotCode","boxes","netRupees"]'],
    ['NTPL-SEED-LOT-ML', 'LOT_SOLD', 'SMS', 'ml', config.MSG91_LOT_SOLD_TEMPLATE_ID, config.MSG91_SENDER_ID, true, 'HarbourOS: ലോട്ട് {{lotCode}} ({{boxes}} ബോക്സ്) ലേലം ചെയ്തു. തുക: ₹{{netRupees}} (95% വിഹിതം).', '["lotCode","boxes","netRupees"]'],
    ['NTPL-SEED-PAY-EN', 'PAYOUT_READY', 'SMS', 'en', config.MSG91_PAYOUT_READY_TEMPLATE_ID, config.MSG91_SENDER_ID, false, 'HarbourOS: Payout {{batchCode}} settled. INR {{amountRupees}} credited via UTR {{bankUtr}}.', '["batchCode","amountRupees","bankUtr"]'],
    ['NTPL-SEED-PAY-ML', 'PAYOUT_READY', 'SMS', 'ml', config.MSG91_PAYOUT_READY_TEMPLATE_ID, config.MSG91_SENDER_ID, true, 'HarbourOS: ബാച്ച് {{batchCode}} തീർപ്പാക്കി. തുക ₹{{amountRupees}} ബാങ്ക് UTR: {{bankUtr}}.', '["batchCode","amountRupees","bankUtr"]'],
  ];
  for (const [tplId, code, channel, locale, dltId, senderId, isUnicode, body, varsJson] of dltTemplates) {
    await db.query(
      `INSERT INTO core.notification_templates (template_id, tenant_id, template_code, channel, locale, dlt_template_id, sender_id, is_unicode, body_template, variables_json, is_active, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true,$11,$11) ON CONFLICT (tenant_id, template_code, channel, locale) DO NOTHING`,
      [tplId, tenantId, code, channel, locale, dltId, senderId, isUnicode, body, varsJson, nowIso]
    );
  }
  await db.query(
    `INSERT INTO core.saas_subscriptions (subscription_id, tenant_id, plan_code, plan_name, commercial_mode, monthly_fee_paise, grace_period_days, status, legal_signoff_ref, created_at, updated_at)
     VALUES ('SUB-SEED-MUN-01', $1, 'MODE_A_STANDARD', 'HarbourOS Mode A Fixed Monthly Plan', 'FIXED_SAAS_ONLY', 2500000, 15, 'ACTIVE', NULL, $2, $2) ON CONFLICT (tenant_id) DO NOTHING`,
    [tenantId, nowIso]
  );
}

