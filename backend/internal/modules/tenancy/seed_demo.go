package tenancy

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/crypto/envelope"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/domain/ledgerhash"
	"github.com/harbouros/backend/internal/modules/common"
)

const DemoTenantID = "munambam-demo"

// SeedDemoHarbour idempotently seeds the Munambam Fishing Harbour preview dataset.
// Caller MUST enforce DEMO_MODE=true and APP_ENV!="production".
func SeedDemoHarbour(ctx context.Context, pools *db.Pools, qrSecret, encKey string, now time.Time) (bool, error) {
	var seeded bool
	if now.IsZero() {
		now = time.Now().UTC()
	}
	nowISO := common.NowUTCISO(now)
	todayIST := common.TenantRuntime{TenantID: DemoTenantID, Timezone: "Asia/Kolkata", Status: "ACTIVE"}.BusinessDate(now)

	err := pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM core.tenants WHERE tenant_id = $1)`, DemoTenantID).Scan(&exists); err != nil {
			return err
		}
		if exists {
			return nil
		}

		tID := DemoTenantID
		if _, err := tx.Exec(ctx, `
			INSERT INTO core.tenants (
				tenant_id, slug, short_code, name_en, name_ml, centre_type, floor_enforcement,
				active_policy_id, hms_account_id, coop_pool_account_id,
				harbouros_revenue_account_id, gst_payable_account_id,
				timezone, gstin, state_code, status, created_at
			) VALUES (
				$1, 'munambam-harbour', 'MUN', 'Munambam Fishing Harbour (HMS)', 'മുനമ്പം ഫിഷിംഗ് ഹാർബർ (HMS)',
				'KERALA_HARBOUR', 'WARN', 'POL-MUN-V1', 'ACC-HMS-MUN', 'ACC-COOP-MUN',
				'ACC-REV-HOS', 'ACC-GST-HOS', 'Asia/Kolkata', '32AAAHM0142K1Z8', '32', 'ACTIVE', $2
			)
		`, tID, now); err != nil {
			return fmt.Errorf("insert demo tenant: %w", err)
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO core.commission_policies (
				policy_id, tenant_id, version_num, commercial_mode, commission_bps,
				auctioneer_share_bps, hms_share_bps, fisher_bonus_share_bps, coop_share_bps,
				institutional_tech_share_bps, buyer_fee_bps, gst_rate_bps,
				notification_ref, legal_basis_ref, effective_from
			) VALUES (
				'POL-MUN-V1', $1, 1, 'FIXED_SAAS_ONLY', 500,
				2000, 2000, 4000, 2000,
				2000, 100, 1800,
				'GO(P) No. 18/2021/F&PD', 'Kerala Fish Auctioning, Marketing and Maintenance of Quality Act, 2021 (Act 16 of 2021) §16', '2026-01-01'
			)
		`, tID); err != nil {
			return fmt.Errorf("insert demo policy: %w", err)
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO ledger.heads (tenant_id, last_entry_seq, last_row_hash)
			VALUES ($1, 0, $2)
		`, tID, ledgerhash.GenesisPrevHash); err != nil {
			return fmt.Errorf("insert demo ledger head: %w", err)
		}

		instAccounts := [][5]string{
			{"ACC-HMS-MUN", "HMS_FUND", "2100-HMS", "Munambam HMS Statutory 20% Fund", "HMS-MUN"},
			{"ACC-COOP-MUN", "COOP_SOCIETY_FUND", "2200-COOP", "Primary Co-op Societies 20% Pool", "SOC-MUN-01"},
			{"ACC-REV-HOS", "HARBOUROS_REVENUE", "4000-HOS", "HarbourOS Platform Revenue Account", "HARBOUROS"},
			{"ACC-GST-HOS", "GST_PAYABLE", "2400-GST", "Output GST Payable (18% on Buyer Fee)", "TAX-GST"},
			{"ACC-BANK-MUN", "BANK_CLEARING", "1100-BANK", "Munambam HMS Nodal Bank Clearing Account", "HMS-MUN"},
		}
		for _, a := range instAccounts {
			if _, err := tx.Exec(ctx, `
				INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
				VALUES ($1,$2,$3,$4,$5,$6,0)
			`, a[0], tID, a[1], a[2], a[3], a[4]); err != nil {
				return fmt.Errorf("insert inst account %s: %w", a[0], err)
			}
		}

		users := []struct {
			id, phone, name, role, pin string
			ref                        *string
		}{
			{"USR-WEIGH-01", "+919447000001", "Sajeev K. (Weighing Operator)", "WEIGHING_OPERATOR", "1234", nil},
			{"USR-AUCT-01", "+919447000002", "K. Balakrishnan Nair (Deputed Auctioneer)", "LICENSED_AUCTIONEER", "1234", strPtr("LIC-MUN-001")},
			{"USR-BUYER-01", "+919447000003", "Ramesh Menon (Apex Marine Exports)", "WHOLESALE_BUYER", "1234", strPtr("BUY-01")},
			{"USR-FISHER-01", "+919447000004", "Antony Varghese (St. Antony II Owner)", "FISHERMAN_BOAT_OWNER", "1234", strPtr("FSH-01")},
			{"USR-INSP-01", "+919447000005", "Dr. Lekshmi R. (Food Safety & Quality Inspector)", "AUTHORIZED_INSPECTOR", "1234", nil},
			{"USR-HADMIN-01", "+919447000006", "Capt. Mathew Thomas (Harbour Secretary)", "HARBOUR_ADMIN", "2468", nil},
			{"USR-ACCT-01", "+919447000007", "Deepa Krishnan (HMS Chief Accountant)", "ACCOUNTANT", "3579", nil},
			{"USR-SUPER-01", "+919447000008", "Thejas R. (Platform Super Admin)", "SUPER_ADMIN", "9999", nil},
			{"USR-BUY-02", "+919447000099", "Kochi Seafoods Buyer", "WHOLESALE_BUYER", "1234", strPtr("BUY-02")},
		}
		for _, u := range users {
			pinHash, err := auth.HashSupervisorPIN(u.pin)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO core.users (user_id, tenant_id, phone_e164, full_name, role, pin_code, supervisor_pin_hash, entity_ref_id, is_active)
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true)
			`, u.id, tID, u.phone, u.name, u.role, u.pin, pinHash, u.ref); err != nil {
				return fmt.Errorf("insert demo user %s: %w", u.id, err)
			}
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO harbour.coop_societies (society_id, tenant_id, name_en, name_ml, reg_no, is_active)
			VALUES
				('SOC-MUN-01', $1, 'Munambam Matsya Thozhilali Co-op Society', 'മുനമ്പം മത്സ്യത്തൊഴിലാളി സഹകരണ സംഘം', 'KL-EKM-F-104', true),
				('SOC-VYP-02', $1, 'Vypin Coastal Fishermen Co-op Society', 'വൈപ്പിൻ തീരദേശ മത്സ്യത്തൊഴിലാളി സംഘം', 'KL-EKM-F-219', true)
		`, tID); err != nil {
			return fmt.Errorf("insert demo societies: %w", err)
		}

		fishermen := [][5]string{
			{"FSH-01", "Antony Varghese", "+919447000004", "KFWFB-EKM-8821", "SOC-MUN-01"},
			{"FSH-02", "Babu Karunakaran", "+919447000012", "KFWFB-EKM-8845", "SOC-MUN-01"},
			{"FSH-03", "Xavier Joseph", "+919447000013", "KFWFB-EKM-8902", "SOC-VYP-02"},
			{"FSH-04", "Shaji P.K.", "+919447000014", "KFWFB-EKM-8950", "SOC-VYP-02"},
		}
		for _, f := range fishermen {
			payAcc := "ACC-FSH-PAY-" + f[0]
			escAcc := "ACC-FSH-ESC-" + f[0]
			if _, err := tx.Exec(ctx, `
				INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
				VALUES
					($1, $3, 'FISHERMAN_PAYABLE', $4, $5, $6, 0),
					($2, $3, 'FISHERMAN_BONUS_ESCROW', $7, $8, $6, 0)
			`, payAcc, escAcc, tID, "2010-"+f[0], f[1]+" — Net Settlement Payable (95%)", f[0], "2300-"+f[0], f[1]+" — Statutory Bonus Escrow (Act 16 §17(4))"); err != nil {
				return fmt.Errorf("insert fisher accounts %s: %w", f[0], err)
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO harbour.fishermen (fisherman_id, tenant_id, full_name, phone_e164, welfare_board_no, coop_society_id, payable_account_id, bonus_escrow_account_id, is_active)
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true)
			`, f[0], tID, f[1], f[2], f[3], f[4], payAcc, escAcc); err != nil {
				return fmt.Errorf("insert fisherman %s: %w", f[0], err)
			}
		}

		vessels := []struct {
			id, reg, nameEn, nameMl, owner, qr string
			hasLoan                            bool
			loanSoc                            *string
		}{
			{"VSL-01", "IND-KL-07-MM-1104", "St. Antony II", "സെന്റ് ആന്റണി II", "FSH-01", "QR-VSL-1104", true, strPtr("SOC-MUN-01")},
			{"VSL-02", "IND-KL-07-MM-2048", "Kadalamma", "കടലമ്മ", "FSH-02", "QR-VSL-2048", false, nil},
			{"VSL-03", "IND-KL-07-MM-3319", "Sagar Rani", "സാഗർ റാണി", "FSH-03", "QR-VSL-3319", false, nil},
			{"VSL-04", "IND-KL-07-MM-4090", "Vypin Star", "വൈപ്പിൻ സ്റ്റാർ", "FSH-04", "QR-VSL-4090", true, strPtr("SOC-VYP-02")},
		}
		for _, v := range vessels {
			if _, err := tx.Exec(ctx, `
				INSERT INTO harbour.vessels (vessel_id, tenant_id, registration_no, vessel_name_en, vessel_name_ml, owner_fisherman_id, has_active_society_loan, loan_coop_society_id, qr_token, is_active)
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true)
			`, v.id, tID, v.reg, v.nameEn, v.nameMl, v.owner, v.hasLoan, v.loanSoc, v.qr); err != nil {
				return fmt.Errorf("insert vessel %s: %w", v.id, err)
			}
		}

		licences := []struct {
			id, userID, name, no, status, from, until string
			soc                                       *string
		}{
			{"LIC-MUN-001", "USR-AUCT-01", "K. Balakrishnan Nair (Deputed - SOC-MUN-01)", "KL-HMS-MUN-AUCT-2024-01", "ACTIVE", "2025-04-01", "2028-03-31", strPtr("SOC-MUN-01")},
			{"LIC-MUN-002", "USR-AUCT-01", "P. Sreedharan (Private Licensed)", "KL-HMS-MUN-AUCT-2024-02", "ACTIVE", "2025-04-01", "2027-12-31", nil},
			{"LIC-MUN-003", "USR-AUCT-01", "M. Varghese (Expired Licence)", "KL-HMS-MUN-AUCT-2022-09", "EXPIRED", "2022-06-01", "2025-05-31", nil},
		}
		for _, l := range licences {
			accID := "ACC-AUCT-" + l.id
			if _, err := tx.Exec(ctx, `
				INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
				VALUES ($1,$2,'AUCTIONEER_PAYABLE',$3,$4,$5,0)
			`, accID, tID, "2150-"+l.id, l.name+" — 20% Commission Account", l.id); err != nil {
				return fmt.Errorf("insert licence account %s: %w", l.id, err)
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO harbour.auctioneer_licences (licence_id, tenant_id, auctioneer_user_id, auctioneer_name, licence_no, status, valid_from, valid_until, deputed_by_society_id, payable_account_id, is_active)
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true)
			`, l.id, tID, l.userID, l.name, l.no, l.status, l.from, l.until, l.soc, accID); err != nil {
				return fmt.Errorf("insert licence %s: %w", l.id, err)
			}
		}

		buyers := []struct {
			id, name, gstin string
			paddle          int
			expReg          *string
			escrow, credit  int64
		}{
			{"BUY-01", "Apex Marine Exports Pvt Ltd", "32AABCA8812K1Z5", 101, strPtr("MPEDA/KL/EXP/1092"), 250000000, 500000000},
			{"BUY-02", "Cochin Seafoods & Cold Chain", "32AAECC2401M1Z2", 104, strPtr("MPEDA/KL/EXP/1148"), 120000000, 350000000},
			{"BUY-03", "Malabar Pelagic Traders", "32AADCM9910P1Z9", 108, nil, 80000000, 150000000},
			{"BUY-04", "Kochi Harbour Wholesale Syndicate", "32AAFKH4412D1Z1", 112, nil, 45000000, 100000000},
			{"BUY-05", "BlueWater EU Export House", "32AABCB7721Q1Z8", 115, strPtr("MPEDA/KL/EXP/1205"), 300000000, 600000000},
			{"BUY-06", "Vembanad Local Market Supplies", "32AACCV3310R1Z4", 119, nil, 15000000, 25000000},
		}
		for _, b := range buyers {
			recAcc := "ACC-BUY-" + b.id
			if _, err := tx.Exec(ctx, `
				INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
				VALUES ($1,$2,'BUYER_RECEIVABLE',$3,$4,$5,0)
			`, recAcc, tID, "1200-"+b.id, b.name+" — Clearing Receivable", b.id); err != nil {
				return fmt.Errorf("insert buyer account %s: %w", b.id, err)
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO harbour.buyers (buyer_id, tenant_id, buyer_name, paddle_no, gstin, export_reg_no, escrow_balance_paise, approved_credit_paise, unsettled_payables_paise, active_holds_paise, receivable_account_id, bank_guarantee_paise, is_active, state_code)
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,0,$9,0,true,'32')
			`, b.id, tID, b.name, b.paddle, b.gstin, b.expReg, b.escrow, b.credit, recAcc); err != nil {
				return fmt.Errorf("insert buyer %s: %w", b.id, err)
			}
		}

		speciesList := []struct {
			id, code, nameEn, nameMl, sci string
			floorPaise                    int64
			exp                           bool
		}{
			{"SPC-01", "NEYMEEN", "Seer Fish (King Mackerel)", "നെയ്മീൻ (Neymeen)", "Scomberomorus commerson", 68000, true},
			{"SPC-02", "NARAN", "Indian White Prawn", "നാരൻ ചെമ്മീൻ (Naran Chemmeen)", "Fenneropenaeus indicus", 52000, true},
			{"SPC-03", "CHOORA", "Yellowfin Tuna", "ചൂര (Choora)", "Thunnus albacares", 34000, true},
			{"SPC-04", "KARIMEEN", "Pearl Spot", "കരിമീൻ (Karimeen)", "Etroplus suratensis", 55000, false},
			{"SPC-05", "AVOLI", "Silver Pomfret", "ആവോലി (Avoli)", "Pampus argenteus", 72000, true},
			{"SPC-06", "KOONTHAL", "Indian Squid", "കൂന്തൽ (Koonthal)", "Uroteuthis duvaucelii", 29000, true},
			{"SPC-07", "AYALA", "Indian Mackerel", "അയല (Ayala)", "Rastrelliger kanagurta", 18000, false},
			{"SPC-08", "MATHI", "Indian Oil Sardine", "മത്തി (Mathi)", "Sardinella longiceps", 12000, false},
		}
		for _, sp := range speciesList {
			if _, err := tx.Exec(ctx, `
				INSERT INTO harbour.species (species_id, tenant_id, code, name_en, name_ml, scientific_name, floor_price_paise_per_kg, export_eligible, is_active)
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true)
			`, sp.id, tID, sp.code, sp.nameEn, sp.nameMl, sp.sci, sp.floorPaise, sp.exp); err != nil {
				return fmt.Errorf("insert species %s: %w", sp.id, err)
			}
		}

		primaryFloorID := "FLR-" + tID + "-01"
		secondaryFloorID := "FLR-" + tID + "-02"
		if _, err := tx.Exec(ctx, `
			INSERT INTO auction.floors (
				floor_id, tenant_id, floor_code, name_en, name_ml,
				active_lot_id, auction_mode, min_bid_increment_paise,
				dutch_start_price_paise, dutch_floor_price_paise, dutch_step_paise, dutch_interval_sec,
				is_active, created_at, updated_at
			) VALUES
				($1, $3, 'PIT-01', 'Main Auction Pit 1', 'പ്രധാന ലേല തട്ട് 1', NULL, 'PHYSICAL_SHOUT', 1000, 78000, 68000, 1000, 3, true, $4, $4),
				($2, $3, 'PIT-02', 'Export Jetty Pit 2', 'എക്സ്പോർട്ട് ജെട്ടി തട്ട് 2', NULL, 'DUTCH_CLOCK', 1000, 65000, 52000, 1000, 3, true, $4, $4)
		`, primaryFloorID, secondaryFloorID, tID, now); err != nil {
			return fmt.Errorf("insert demo floors: %w", err)
		}

		seedLots := []struct {
			id, code, vesselID, fisherID, speciesID, status, notes string
			boxes                                                  int
			grams                                                  int64
			temp                                                   float64
			grade, inspectedBy, floorID                            *string
		}{
			{"LOT-2026-001", "MUN-261106-001", "VSL-01", "FSH-01", "SPC-01", "OPEN_FOR_AUCTION", "Organoleptic & core temperature check passed (Act 16 §21)", 10, 250000, 1.8, strPtr("A_EXPORT"), strPtr("USR-INSP-01"), &primaryFloorID},
			{"LOT-2026-002", "MUN-261106-002", "VSL-02", "FSH-02", "SPC-02", "OPEN_FOR_AUCTION", "Organoleptic & core temperature check passed (Act 16 §21)", 8, 200000, 2.1, strPtr("A_EXPORT"), strPtr("USR-INSP-01"), nil},
			{"LOT-2026-003", "MUN-261106-003", "VSL-03", "FSH-03", "SPC-03", "OPEN_FOR_AUCTION", "Organoleptic & core temperature check passed (Act 16 §21)", 12, 360000, 1.5, strPtr("A_EXPORT"), strPtr("USR-INSP-01"), nil},
			{"LOT-2026-004", "MUN-261106-004", "VSL-02", "FSH-02", "SPC-05", "WEIGHED_PENDING_INSPECTION", "Weighed at dockside terminal; awaiting quality inspection", 6, 150000, 2.0, nil, nil, nil},
			{"LOT-2026-005", "MUN-261106-005", "VSL-03", "FSH-03", "SPC-08", "BLOCKED_UNFIT", "Core temp > 8C & gill discoloration — rejected under Act 16 §21", 5, 125000, 9.4, strPtr("REJECTED_UNFIT"), strPtr("USR-INSP-01"), nil},
		}
		for _, l := range seedLots {
			qrSig := auth.SignHMACSHA256Hex(fmt.Sprintf("%s|%s|%d", l.id, l.vesselID, l.grams), qrSecret)
			if _, err := tx.Exec(ctx, `
				INSERT INTO auction.lots (
					lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
					sale_unit_type, total_boxes, available_boxes, net_grams, available_grams,
					core_temp_c, inspection_grade, inspection_notes, inspected_by_user_id, weighed_by_user_id,
					weight_source, qr_signature, status, business_date, floor_id, created_at
				) VALUES ($1,$2,$3,$4,$5,$6,'BOX',$7,$7,$8,$8,$9,$10,$11,$12,'USR-WEIGH-01','MANUAL',$13,$14,$15,$16,$17)
			`, l.id, tID, l.code, l.vesselID, l.fisherID, l.speciesID, l.boxes, l.grams, l.temp, l.grade, l.notes, l.inspectedBy, qrSig, l.status, todayIST, l.floorID, now); err != nil {
				return fmt.Errorf("insert demo lot %s: %w", l.id, err)
			}
		}

		if _, err := tx.Exec(ctx, `UPDATE auction.floors SET active_lot_id = 'LOT-2026-001' WHERE floor_id = $1`, primaryFloorID); err != nil {
			return fmt.Errorf("activate demo lot on floor: %w", err)
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO auction.sessions (
				session_id, tenant_id, floor_id, session_code, auction_mode, active_lot_id,
				leader_device_id, fencing_token, lease_expires_at,
				dutch_start_price_paise, dutch_floor_price_paise, status
			) VALUES ('SES-MUN-MORNING-01', $1, $2, 'PIT-01-MORNING', 'PHYSICAL_SHOUT', 'LOT-2026-001', 'TAB-PIT-01', 10, '2028-12-31T23:59:59.000Z', 78000, 68000, 'OPEN')
		`, tID, primaryFloorID); err != nil {
			return fmt.Errorf("insert demo session: %w", err)
		}

		// Verified encrypted bank accounts for fishermen so payout batches work out of the box
		if len(encKey) >= 64 {
			bankSeeds := []struct{ id, entityID, holder, ifsc, acctNo, bank string }{
				{"BA-MUN-FSH-01", "FSH-01", "Antony Varghese", "FDRL0001042", "10420100188210", "Federal Bank"},
				{"BA-MUN-FSH-02", "FSH-02", "Babu Karunakaran", "SBIN0008642", "30420100994411", "State Bank of India"},
			}
			for _, b := range bankSeeds {
				aad := tID + "|FISHERMAN|" + b.entityID
				ct, err := envelope.Encrypt(b.acctNo, encKey, aad)
				if err != nil {
					return err
				}
				blind, err := envelope.ComputeBlindIndex(b.ifsc+":"+b.acctNo, encKey)
				if err != nil {
					return err
				}
				masked := envelope.MaskBankAccountNumber(b.acctNo)
				if _, err := tx.Exec(ctx, `
					INSERT INTO harbour.beneficiary_bank_accounts (
						bank_account_id, tenant_id, beneficiary_type, beneficiary_entity_id,
						holder_name, ifsc_code, account_number_ciphertext, account_number_masked,
						account_number_hash, bank_name, branch_name,
						verification_status, verification_method, verified_at,
						primary_verified_by_user_id, secondary_verified_by_user_id,
						is_active, created_by_user_id, created_at, updated_at
					) VALUES (
						$1,$2,'FISHERMAN',$3,$4,$5,$6,$7,$8,$9,'Munambam Harbour Branch',
						'VERIFIED','DUAL_OPERATOR_MANUAL',$10,'USR-ACCT-01','USR-HADMIN-01',true,'USR-ACCT-01',$10,$10
					)
				`, b.id, tID, b.entityID, b.holder, b.ifsc, ct, masked, blind, b.bank, now); err != nil {
					return fmt.Errorf("insert demo bank account %s: %w", b.id, err)
				}
			}
		}

		// Initial audit entry
		if err := common.WriteAudit(ctx, tx, tID, "USR-SUPER-01", "SUPER_ADMIN", "DEMO_HARBOUR_SEEDED", "TENANT", tID, map[string]any{
			"engine": "harbouros-go-api", "seededAt": nowISO,
		}, now); err != nil {
			return err
		}

		seeded = true
		return nil
	})
	return seeded, err
}

func strPtr(s string) *string { return &s }
