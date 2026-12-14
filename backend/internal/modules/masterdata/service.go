package masterdata

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/domain/gst"
	"github.com/harbouros/backend/internal/modules/common"
)

type Service struct {
	Pools *db.Pools
	Now   func() time.Time
}

func NewService(pools *db.Pools) *Service {
	return &Service{Pools: pools, Now: time.Now}
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

type Society struct {
	SocietyID string `json:"societyId"`
	TenantID  string `json:"tenantId"`
	NameEn    string `json:"nameEn"`
	NameMl    string `json:"nameMl"`
	RegNo     string `json:"regNo"`
	IsActive  bool   `json:"isActive"`
}

func (s *Service) CreateSociety(ctx context.Context, tenantID, actorUserID, actorRole, nameEn, nameMl, regNo string) (Society, error) {
	if strings.TrimSpace(nameEn) == "" || strings.TrimSpace(regNo) == "" {
		return Society{}, common.ErrBadRequest("INVALID_INPUT", "nameEn and regNo are required")
	}
	if strings.TrimSpace(nameMl) == "" {
		nameMl = nameEn
	}
	now := s.now().UTC()
	var out Society
	err := s.Pools.WithTenant(ctx, tenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, tenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		id := common.NewID("soc")
		if _, err := tx.Exec(ctx, `
			INSERT INTO harbour.coop_societies (society_id, tenant_id, name_en, name_ml, reg_no, is_active)
			VALUES ($1,$2,$3,$4,$5,true)
		`, id, tenantID, strings.TrimSpace(nameEn), strings.TrimSpace(nameMl), strings.TrimSpace(regNo)); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, tenantID, actorUserID, actorRole, "COOP_SOCIETY_CREATED", "COOP_SOCIETY", id, map[string]any{"regNo": regNo}, now); err != nil {
			return err
		}
		out = Society{SocietyID: id, TenantID: tenantID, NameEn: nameEn, NameMl: nameMl, RegNo: regNo, IsActive: true}
		return nil
	})
	return out, err
}

type Species struct {
	SpeciesID             string `json:"speciesId"`
	TenantID              string `json:"tenantId"`
	Code                  string `json:"code"`
	NameEn                string `json:"nameEn"`
	NameMl                string `json:"nameMl"`
	ScientificName        string `json:"scientificName"`
	FloorPricePaisePerKg  int64  `json:"floorPricePaisePerKg"`
	ExportEligible        bool   `json:"exportEligible"`
	IsActive              bool   `json:"isActive"`
}

type CreateSpeciesInput struct {
	Code                 string `json:"code"`
	NameEn               string `json:"nameEn"`
	NameMl               string `json:"nameMl"`
	ScientificName       string `json:"scientificName"`
	FloorPricePaisePerKg int64  `json:"floorPricePaisePerKg"`
	ExportEligible       bool   `json:"exportEligible"`
}

func (s *Service) CreateSpecies(ctx context.Context, tenantID, actorUserID, actorRole string, in CreateSpeciesInput) (Species, error) {
	if strings.TrimSpace(in.Code) == "" || strings.TrimSpace(in.NameEn) == "" || in.FloorPricePaisePerKg < 0 {
		return Species{}, common.ErrBadRequest("INVALID_INPUT", "code, nameEn and non-negative floorPricePaisePerKg are required")
	}
	nameMl := strings.TrimSpace(in.NameMl)
	if nameMl == "" {
		nameMl = in.NameEn
	}
	sci := strings.TrimSpace(in.ScientificName)
	if sci == "" {
		sci = in.NameEn
	}
	now := s.now().UTC()
	var out Species
	err := s.Pools.WithTenant(ctx, tenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, tenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		id := common.NewID("sp")
		code := strings.ToUpper(strings.TrimSpace(in.Code))
		if _, err := tx.Exec(ctx, `
			INSERT INTO harbour.species (
				species_id, tenant_id, code, name_en, name_ml, scientific_name,
				floor_price_paise_per_kg, export_eligible, is_active
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true)
		`, id, tenantID, code, strings.TrimSpace(in.NameEn), nameMl, sci, in.FloorPricePaisePerKg, in.ExportEligible); err != nil {
			return err
		}
		if in.FloorPricePaisePerKg > 0 {
			_, _ = tx.Exec(ctx, `
				INSERT INTO harbour.floor_price_history (history_id, tenant_id, species_id, new_floor_paise_per_kg, changed_by_user_id, effective_from)
				VALUES ($1,$2,$3,$4,$5,$6)
			`, common.NewID("fph"), tenantID, id, in.FloorPricePaisePerKg, actorUserID, now)
		}
		if err := common.WriteAudit(ctx, tx, tenantID, actorUserID, actorRole, "SPECIES_CREATED", "SPECIES", id, map[string]any{"code": code, "floorPricePaisePerKg": in.FloorPricePaisePerKg}, now); err != nil {
			return err
		}
		out = Species{
			SpeciesID: id, TenantID: tenantID, Code: code, NameEn: in.NameEn, NameMl: nameMl,
			ScientificName: sci, FloorPricePaisePerKg: in.FloorPricePaisePerKg, ExportEligible: in.ExportEligible, IsActive: true,
		}
		return nil
	})
	return out, err
}

type Fisherman struct {
	FishermanID          string `json:"fishermanId"`
	TenantID             string `json:"tenantId"`
	FullName             string `json:"fullName"`
	PhoneE164            string `json:"phoneE164"`
	WelfareBoardNo       string `json:"welfareBoardNo"`
	CoopSocietyID        string `json:"coopSocietyId"`
	PayableAccountID     string `json:"payableAccountId"`
	BonusEscrowAccountID string `json:"bonusEscrowAccountId"`
	IsActive             bool   `json:"isActive"`
}

type CreateFishermanInput struct {
	FullName       string `json:"fullName"`
	PhoneE164      string `json:"phoneE164"`
	WelfareBoardNo string `json:"welfareBoardNo"`
	CoopSocietyID  string `json:"coopSocietyId"`
	NFDPID         string `json:"nfdpId"`
}

func (s *Service) CreateFisherman(ctx context.Context, tenantID, actorUserID, actorRole string, in CreateFishermanInput) (Fisherman, error) {
	if strings.TrimSpace(in.FullName) == "" || strings.TrimSpace(in.PhoneE164) == "" || strings.TrimSpace(in.CoopSocietyID) == "" {
		return Fisherman{}, common.ErrBadRequest("INVALID_INPUT", "fullName, phoneE164, and coopSocietyId are required")
	}
	wbNo := strings.TrimSpace(in.WelfareBoardNo)
	if wbNo == "" {
		wbNo = "KFWB-" + common.NewID("f")[2:10]
	}
	now := s.now().UTC()
	var out Fisherman
	err := s.Pools.WithTenant(ctx, tenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, tenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		fid := common.NewID("fsh")
		payAcc := common.NewID("acc-fpay")
		bonAcc := common.NewID("acc-fbon")
		if _, err := tx.Exec(ctx, `
			INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
			VALUES
				($1, $3, 'FISHERMAN_PAYABLE', $4, $5, $6, 0),
				($2, $3, 'FISHERMAN_BONUS_ESCROW', $7, $8, $6, 0)
		`, payAcc, bonAcc, tenantID, "FPAY-"+fid[4:12], "Fisher Payable "+in.FullName, fid, "FBON-"+fid[4:12], "Fisher Bonus Escrow "+in.FullName); err != nil {
			return err
		}
		var nfdp *string
		if strings.TrimSpace(in.NFDPID) != "" {
			v := strings.TrimSpace(in.NFDPID)
			nfdp = &v
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO harbour.fishermen (
				fisherman_id, tenant_id, full_name, phone_e164, welfare_board_no,
				coop_society_id, payable_account_id, bonus_escrow_account_id, nfdp_id, is_active
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true)
		`, fid, tenantID, strings.TrimSpace(in.FullName), strings.TrimSpace(in.PhoneE164), wbNo, in.CoopSocietyID, payAcc, bonAcc, nfdp); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, tenantID, actorUserID, actorRole, "FISHERMAN_CREATED", "FISHERMAN", fid, map[string]any{"welfareBoardNo": wbNo}, now); err != nil {
			return err
		}
		out = Fisherman{
			FishermanID: fid, TenantID: tenantID, FullName: in.FullName, PhoneE164: in.PhoneE164,
			WelfareBoardNo: wbNo, CoopSocietyID: in.CoopSocietyID, PayableAccountID: payAcc,
			BonusEscrowAccountID: bonAcc, IsActive: true,
		}
		return nil
	})
	return out, err
}

type Vessel struct {
	VesselID             string `json:"vesselId"`
	TenantID             string `json:"tenantId"`
	RegistrationNo       string `json:"registrationNo"`
	VesselNameEn         string `json:"vesselNameEn"`
	VesselNameMl         string `json:"vesselNameMl"`
	OwnerFishermanID     string `json:"ownerFishermanId"`
	HasActiveSocietyLoan bool   `json:"hasActiveSocietyLoan"`
	LoanCoopSocietyID    string `json:"loanCoopSocietyId,omitempty"`
	QRToken              string `json:"qrToken"`
}

type CreateVesselInput struct {
	RegistrationNo       string `json:"registrationNo"`
	VesselNameEn         string `json:"vesselNameEn"`
	VesselNameMl         string `json:"vesselNameMl"`
	OwnerFishermanID     string `json:"ownerFishermanId"`
	HasActiveSocietyLoan bool   `json:"hasActiveSocietyLoan"`
	LoanCoopSocietyID    string `json:"loanCoopSocietyId"`
}

func (s *Service) CreateVessel(ctx context.Context, tenantID, actorUserID, actorRole string, in CreateVesselInput) (Vessel, error) {
	if strings.TrimSpace(in.RegistrationNo) == "" || strings.TrimSpace(in.VesselNameEn) == "" || strings.TrimSpace(in.OwnerFishermanID) == "" {
		return Vessel{}, common.ErrBadRequest("INVALID_INPUT", "registrationNo, vesselNameEn and ownerFishermanId are required")
	}
	nameMl := strings.TrimSpace(in.VesselNameMl)
	if nameMl == "" {
		nameMl = in.VesselNameEn
	}
	now := s.now().UTC()
	var out Vessel
	err := s.Pools.WithTenant(ctx, tenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, tenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		vid := common.NewID("vsl")
		qr := common.NewID("vqr")
		var loanSoc *string
		if strings.TrimSpace(in.LoanCoopSocietyID) != "" {
			v := strings.TrimSpace(in.LoanCoopSocietyID)
			loanSoc = &v
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO harbour.vessels (
				vessel_id, tenant_id, registration_no, vessel_name_en, vessel_name_ml,
				owner_fisherman_id, has_active_society_loan, loan_coop_society_id, qr_token, is_active
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true)
		`, vid, tenantID, strings.ToUpper(strings.TrimSpace(in.RegistrationNo)), strings.TrimSpace(in.VesselNameEn), nameMl,
			in.OwnerFishermanID, in.HasActiveSocietyLoan, loanSoc, qr); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, tenantID, actorUserID, actorRole, "VESSEL_CREATED", "VESSEL", vid, map[string]any{"registrationNo": in.RegistrationNo}, now); err != nil {
			return err
		}
		out = Vessel{
			VesselID: vid, TenantID: tenantID, RegistrationNo: strings.ToUpper(strings.TrimSpace(in.RegistrationNo)),
			VesselNameEn: in.VesselNameEn, VesselNameMl: nameMl, OwnerFishermanID: in.OwnerFishermanID,
			HasActiveSocietyLoan: in.HasActiveSocietyLoan, LoanCoopSocietyID: in.LoanCoopSocietyID, QRToken: qr,
		}
		return nil
	})
	return out, err
}

type Buyer struct {
	BuyerID                string `json:"buyerId"`
	TenantID               string `json:"tenantId"`
	BuyerName              string `json:"buyerName"`
	PaddleNo               int    `json:"paddleNo"`
	GSTIN                  string `json:"gstin,omitempty"`
	StateCode              string `json:"stateCode"`
	EscrowBalancePaise     int64  `json:"escrowBalancePaise"`
	ApprovedCreditPaise    int64  `json:"approvedCreditPaise"`
	UnsettledPayablesPaise int64  `json:"unsettledPayablesPaise"`
	ActiveHoldsPaise       int64  `json:"activeHoldsPaise"`
	ReceivableAccountID    string `json:"receivableAccountId"`
}

type CreateBuyerInput struct {
	BuyerName           string `json:"buyerName"`
	PaddleNo            int    `json:"paddleNo"`
	GSTIN               string `json:"gstin"`
	StateCode           string `json:"stateCode"`
	EscrowBalancePaise  int64  `json:"escrowBalancePaise"`
	ApprovedCreditPaise int64  `json:"approvedCreditPaise"`
}

func (s *Service) CreateBuyer(ctx context.Context, tenantID, actorUserID, actorRole string, in CreateBuyerInput) (Buyer, error) {
	if strings.TrimSpace(in.BuyerName) == "" || in.PaddleNo <= 0 {
		return Buyer{}, common.ErrBadRequest("INVALID_INPUT", "buyerName and positive paddleNo are required")
	}
	var gstinPtr *string
	stateCode := strings.TrimSpace(in.StateCode)
	if strings.TrimSpace(in.GSTIN) != "" {
		if err := gst.ValidateGSTIN(in.GSTIN); err != nil {
			return Buyer{}, common.ErrBadRequest("INVALID_GSTIN", err.Error())
		}
		g := strings.ToUpper(strings.TrimSpace(in.GSTIN))
		gstinPtr = &g
		if stateCode == "" {
			stateCode = g[:2]
		}
	}
	if stateCode == "" {
		stateCode = "32"
	}
	now := s.now().UTC()
	var out Buyer
	err := s.Pools.WithTenant(ctx, tenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, tenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		bid := common.NewID("buy")
		recAcc := common.NewID("acc-brec")
		if _, err := tx.Exec(ctx, `
			INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
			VALUES ($1,$2,'BUYER_RECEIVABLE',$3,$4,$5,0)
		`, recAcc, tenantID, "BREC-"+bid[4:12], "Buyer Receivable "+in.BuyerName, bid); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO harbour.buyers (
				buyer_id, tenant_id, buyer_name, paddle_no, gstin, escrow_balance_paise,
				approved_credit_paise, unsettled_payables_paise, active_holds_paise,
				receivable_account_id, bank_guarantee_paise, is_active, state_code
			) VALUES ($1,$2,$3,$4,$5,$6,$7,0,0,$8,0,true,$9)
		`, bid, tenantID, strings.TrimSpace(in.BuyerName), in.PaddleNo, gstinPtr, in.EscrowBalancePaise, in.ApprovedCreditPaise, recAcc, stateCode); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, tenantID, actorUserID, actorRole, "BUYER_CREATED", "BUYER", bid, map[string]any{"paddleNo": in.PaddleNo}, now); err != nil {
			return err
		}
		out = Buyer{
			BuyerID: bid, TenantID: tenantID, BuyerName: in.BuyerName, PaddleNo: in.PaddleNo,
			StateCode: stateCode, EscrowBalancePaise: in.EscrowBalancePaise, ApprovedCreditPaise: in.ApprovedCreditPaise,
			ReceivableAccountID: recAcc,
		}
		if gstinPtr != nil {
			out.GSTIN = *gstinPtr
		}
		return nil
	})
	return out, err
}

type AuctioneerLicence struct {
	LicenceID        string `json:"licenceId"`
	TenantID         string `json:"tenantId"`
	AuctioneerUserID string `json:"auctioneerUserId"`
	AuctioneerName   string `json:"auctioneerName"`
	LicenceNo        string `json:"licenceNo"`
	Status           string `json:"status"`
	ValidFrom        string `json:"validFrom"`
	ValidUntil       string `json:"validUntil"`
	PayableAccountID string `json:"payableAccountId"`
}

type CreateLicenceInput struct {
	AuctioneerUserID    string `json:"auctioneerUserId"`
	AuctioneerName      string `json:"auctioneerName"`
	LicenceNo           string `json:"licenceNo"`
	ValidFrom           string `json:"validFrom"`
	ValidUntil          string `json:"validUntil"`
	DeputedBySocietyID  string `json:"deputedBySocietyId"`
}

// CreateAuctioneerLicence enforces Act 16 §5 (max 1-year validity window).
func (s *Service) CreateAuctioneerLicence(ctx context.Context, tenantID, actorUserID, actorRole string, in CreateLicenceInput) (AuctioneerLicence, error) {
	if strings.TrimSpace(in.AuctioneerUserID) == "" || strings.TrimSpace(in.LicenceNo) == "" {
		return AuctioneerLicence{}, common.ErrBadRequest("INVALID_INPUT", "auctioneerUserId and licenceNo are required")
	}
	now := s.now().UTC()
	var out AuctioneerLicence
	err := s.Pools.WithTenant(ctx, tenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, tenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		vFrom := strings.TrimSpace(in.ValidFrom)
		if vFrom == "" {
			vFrom = tr.BusinessDate(now)
		}
		fromDate, err := time.Parse("2006-01-02", vFrom)
		if err != nil {
			return common.ErrBadRequest("INVALID_DATE", "validFrom must be YYYY-MM-DD")
		}
		vUntil := strings.TrimSpace(in.ValidUntil)
		if vUntil == "" {
			vUntil = fromDate.AddDate(1, 0, -1).Format("2006-01-02")
		}
		untilDate, err := time.Parse("2006-01-02", vUntil)
		if err != nil {
			return common.ErrBadRequest("INVALID_DATE", "validUntil must be YYYY-MM-DD")
		}
		if untilDate.Before(fromDate) || untilDate.Sub(fromDate) > 366*24*time.Hour {
			return common.ErrUnprocessable("LICENCE_TERM_EXCEEDS_ACT16_S5", "Act 16 §5 auctioneer licence validity cannot exceed 1 year")
		}
		name := strings.TrimSpace(in.AuctioneerName)
		if name == "" {
			_ = tx.QueryRow(ctx, `SELECT full_name FROM core.users WHERE user_id = $1 AND tenant_id = $2`, in.AuctioneerUserID, tenantID).Scan(&name)
			if name == "" {
				return common.ErrNotFound("USER_NOT_FOUND", "Auctioneer user not found")
			}
		}

		licID := common.NewID("lic")
		payAcc := common.NewID("acc-apay")
		if _, err := tx.Exec(ctx, `
			INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
			VALUES ($1,$2,'AUCTIONEER_PAYABLE',$3,$4,$5,0)
		`, payAcc, tenantID, "APAY-"+licID[4:12], "Auctioneer Payable "+name, licID); err != nil {
			return err
		}
		var soc *string
		if strings.TrimSpace(in.DeputedBySocietyID) != "" {
			v := strings.TrimSpace(in.DeputedBySocietyID)
			soc = &v
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO harbour.auctioneer_licences (
				licence_id, tenant_id, auctioneer_user_id, auctioneer_name, licence_no,
				status, valid_from, valid_until, deputed_by_society_id, payable_account_id, is_active
			) VALUES ($1,$2,$3,$4,$5,'ACTIVE',$6,$7,$8,$9,true)
		`, licID, tenantID, in.AuctioneerUserID, name, strings.TrimSpace(in.LicenceNo), vFrom, vUntil, soc, payAcc); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, tenantID, actorUserID, actorRole, "AUCTIONEER_LICENCE_CREATED", "LICENCE", licID, map[string]any{"licenceNo": in.LicenceNo, "validFrom": vFrom, "validUntil": vUntil}, now); err != nil {
			return err
		}
		out = AuctioneerLicence{
			LicenceID: licID, TenantID: tenantID, AuctioneerUserID: in.AuctioneerUserID,
			AuctioneerName: name, LicenceNo: in.LicenceNo, Status: "ACTIVE",
			ValidFrom: vFrom, ValidUntil: vUntil, PayableAccountID: payAcc,
		}
		return nil
	})
	return out, err
}

func (s *Service) ListSpecies(ctx context.Context, tenantID string) ([]Species, error) {
	var out []Species
	err := s.Pools.WithTenant(ctx, tenantID, true, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT species_id, tenant_id, code, name_en, name_ml, scientific_name, floor_price_paise_per_kg, export_eligible, is_active
			FROM harbour.species WHERE tenant_id = $1 AND is_active = true ORDER BY code ASC
		`, tenantID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var x Species
			if err := rows.Scan(&x.SpeciesID, &x.TenantID, &x.Code, &x.NameEn, &x.NameMl, &x.ScientificName, &x.FloorPricePaisePerKg, &x.ExportEligible, &x.IsActive); err != nil {
				return err
			}
			out = append(out, x)
		}
		return rows.Err()
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return []Species{}, nil
	}
	return out, err
}
