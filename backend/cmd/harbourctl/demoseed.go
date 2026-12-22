package main

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/modules/masterdata"
	"github.com/harbouros/backend/internal/modules/tenancy"
	"github.com/harbouros/backend/internal/rbac"
)

type demoSeedSummary struct {
	TenantID         string   `json:"tenantId"`
	Slug             string   `json:"slug"`
	ShortCode        string   `json:"shortCode"`
	BuyersCount      int      `json:"buyersCount"`
	FishermenCount   int      `json:"fishermenCount"`
	VesselsCount     int      `json:"vesselsCount"`
	SpeciesCount     int      `json:"speciesCount"`
	LotsByStatus     map[string]int `json:"lotsByStatus"`
	AllocationsCount int      `json:"allocationsCount"`
	Users            []string `json:"users"`
}

func runDemoSeed(ctx context.Context, cfg config.Config, pools *db.Pools) (demoSeedSummary, error) {
	env := strings.ToLower(strings.TrimSpace(cfg.AppEnv))
	if env == "production" || env == "staging" || (env != "development" && env != "test" && env != "demo") {
		return demoSeedSummary{}, fmt.Errorf("demo-seed REFUSED: APP_ENV=%q is not allowed (only development, test, or demo permitted)", cfg.AppEnv)
	}

	var existingTenants int
	if err := pools.WithPlatform(ctx, true, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT COUNT(*) FROM core.tenants`).Scan(&existingTenants)
	}); err != nil {
		return demoSeedSummary{}, fmt.Errorf("check existing tenants: %w", err)
	}
	if existingTenants > 0 {
		return demoSeedSummary{}, fmt.Errorf("demo-seed REFUSED: database already contains %d tenant(s); refusing to seed over non-empty database", existingTenants)
	}

	tenSvc := tenancy.NewService(pools)
	mdSvc := masterdata.NewService(pools)
	lotSvc := lots.NewService(pools, cfg.QRSigningSecret)
	aucSvc := auction.NewService(pools, nil)

	super, err := tenSvc.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
		PhoneE164: "+919900000001",
		FullName:  "Demo Platform Operator",
	})
	if err != nil {
		return demoSeedSummary{}, fmt.Errorf("seed demo super admin: %w", err)
	}

	ten, err := tenSvc.CreateTenant(ctx, super.UserID, tenancy.CreateTenantInput{
		Slug:             "demo-munambam",
		ShortCode:        "MDEMO",
		NameEn:           "Demo Munambam Fishing Harbour (Synthetic Data)",
		NameMl:           "ഡെമോ മുനമ്പം മത്സ്യബന്ധന തുറമുഖം (മാതൃക ഡാറ്റ)",
		CentreType:       "KERALA_HARBOUR",
		FloorEnforcement: "WARN",
		Timezone:         "Asia/Kolkata",
		GSTIN:            "32AAACD0001D1Z5",
		StateCode:        "32",
		LegalName:        "Demo Harbour Management Society (Synthetic)",
		MonthlyFeePaise:  2500000,
	})
	if err != nil {
		return demoSeedSummary{}, fmt.Errorf("create demo tenant: %w", err)
	}

	mkUser := func(phone, name string, role rbac.Role) (tenancy.OperatorView, auth.SessionClaims, error) {
		u, uErr := tenSvc.CreateOperator(ctx, ten.TenantID, super.UserID, rbac.RoleSuperAdmin, ten.TenantID, tenancy.CreateOperatorInput{
			PhoneE164: phone,
			FullName:  name,
			Role:      string(role),
		})
		if uErr != nil {
			return u, auth.SessionClaims{}, uErr
		}
		return u, auth.SessionClaims{
			Sub: u.UserID, TenantID: ten.TenantID, Role: string(role), FullName: name, PhoneE164: phone,
		}, nil
	}

	adminU, adminC, err := mkUser("+919900000010", "Demo Harbour Admin", rbac.RoleHarbourAdmin)
	if err != nil {
		return demoSeedSummary{}, fmt.Errorf("create demo admin: %w", err)
	}
	auctU, auctC, err := mkUser("+919900000011", "Demo Licensed Auctioneer", rbac.RoleLicensedAuctioneer)
	if err != nil {
		return demoSeedSummary{}, fmt.Errorf("create demo auctioneer: %w", err)
	}
	weighU, weighC, err := mkUser("+919900000012", "Demo Weighing Operator", rbac.RoleWeighingOperator)
	if err != nil {
		return demoSeedSummary{}, fmt.Errorf("create demo weigher: %w", err)
	}
	inspU, inspC, err := mkUser("+919900000013", "Demo Quality Inspector", rbac.RoleAuthorizedInspector)
	if err != nil {
		return demoSeedSummary{}, fmt.Errorf("create demo inspector: %w", err)
	}
	acctU, _, err := mkUser("+919900000014", "Demo Harbour Accountant", rbac.RoleAccountant)
	if err != nil {
		return demoSeedSummary{}, fmt.Errorf("create demo accountant: %w", err)
	}

	soc, err := mdSvc.CreateSociety(ctx, ten.TenantID, adminC.Sub, adminC.Role,
		"Demo Coastal Fishermen Co-op Society", "ഡെമോ തീരദേശ സഹകരണ സംഘം", "DEMO-COOP-001")
	if err != nil {
		return demoSeedSummary{}, fmt.Errorf("create demo society: %w", err)
	}

	now := time.Now().UTC()
	lic, err := mdSvc.CreateAuctioneerLicence(ctx, ten.TenantID, adminC.Sub, adminC.Role, masterdata.CreateLicenceInput{
		AuctioneerUserID:   auctU.UserID,
		AuctioneerName:     auctU.FullName,
		LicenceNo:          "DEMO-LIC-2026-01",
		ValidFrom:          now.Format("2006-01-02"),
		ValidUntil:         now.AddDate(1, 0, -1).Format("2006-01-02"),
		DeputedBySocietyID: soc.SocietyID,
	})
	if err != nil {
		return demoSeedSummary{}, fmt.Errorf("create demo licence: %w", err)
	}

	speciesDefs := []masterdata.CreateSpeciesInput{
		{Code: "SEER", NameEn: "King Seer Fish", NameMl: "നെയ്മീൻ", ScientificName: "Scomberomorus commerson", FloorPricePaisePerKg: 65000, ExportEligible: true},
		{Code: "POM", NameEn: "Silver Pomfret", NameMl: "ആവോലി", ScientificName: "Pampus argenteus", FloorPricePaisePerKg: 58000, ExportEligible: true},
		{Code: "PRN", NameEn: "Tiger Prawn", NameMl: "ചെമ്മീൻ", ScientificName: "Penaeus monodon", FloorPricePaisePerKg: 48000, ExportEligible: true},
		{Code: "MAC", NameEn: "Indian Mackerel", NameMl: "അയല", ScientificName: "Rastrelliger kanagurta", FloorPricePaisePerKg: 18000, ExportEligible: false},
		{Code: "SRD", NameEn: "Oil Sardine", NameMl: "മത്തി", ScientificName: "Sardinella longiceps", FloorPricePaisePerKg: 12000, ExportEligible: false},
	}
	speciesList := make([]masterdata.Species, 0, len(speciesDefs))
	for _, sd := range speciesDefs {
		sp, sErr := mdSvc.CreateSpecies(ctx, ten.TenantID, adminC.Sub, adminC.Role, sd)
		if sErr != nil {
			return demoSeedSummary{}, fmt.Errorf("create demo species %s: %w", sd.Code, sErr)
		}
		speciesList = append(speciesList, sp)
	}

	buyerDefs := []masterdata.CreateBuyerInput{
		{BuyerName: "Demo Malabar Seafood Exports", PaddleNo: 101, GSTIN: "32AAACD0011D1Z5", StateCode: "32", EscrowBalancePaise: 50000000, ApprovedCreditPaise: 100000000},
		{BuyerName: "Demo Cochin Cold Chain Traders", PaddleNo: 102, GSTIN: "32AAACD0012D1Z5", StateCode: "32", EscrowBalancePaise: 30000000, ApprovedCreditPaise: 75000000},
		{BuyerName: "Demo Ernakulam Wholesale Mart", PaddleNo: 103, GSTIN: "32AAACD0013D1Z5", StateCode: "32", EscrowBalancePaise: 20000000, ApprovedCreditPaise: 50000000},
	}
	buyers := make([]masterdata.Buyer, 0, len(buyerDefs))
	for _, bd := range buyerDefs {
		b, bErr := mdSvc.CreateBuyer(ctx, ten.TenantID, adminC.Sub, adminC.Role, bd)
		if bErr != nil {
			return demoSeedSummary{}, fmt.Errorf("create demo buyer %s: %w", bd.BuyerName, bErr)
		}
		buyers = append(buyers, b)
	}

	fishermen := make([]masterdata.Fisherman, 0, 20)
	vessels := make([]masterdata.Vessel, 0, 20)
	for i := 1; i <= 20; i++ {
		f, fErr := mdSvc.CreateFisherman(ctx, ten.TenantID, adminC.Sub, adminC.Role, masterdata.CreateFishermanInput{
			FullName:       fmt.Sprintf("Demo Fisher %02d", i),
			PhoneE164:      fmt.Sprintf("+9199000001%02d", i),
			WelfareBoardNo: fmt.Sprintf("DEMO-WB-%04d", i),
			CoopSocietyID:  soc.SocietyID,
		})
		if fErr != nil {
			return demoSeedSummary{}, fmt.Errorf("create demo fisherman %d: %w", i, fErr)
		}
		fishermen = append(fishermen, f)

		v, vErr := mdSvc.CreateVessel(ctx, ten.TenantID, adminC.Sub, adminC.Role, masterdata.CreateVesselInput{
			RegistrationNo:       fmt.Sprintf("IND-KL-99-DM-%04d", i),
			VesselNameEn:         fmt.Sprintf("Demo Sea Star %02d", i),
			VesselNameMl:         fmt.Sprintf("ഡെമോ സീ സ്റ്റാർ %02d", i),
			OwnerFishermanID:     f.FishermanID,
			HasActiveSocietyLoan: i%5 == 0,
			LoanCoopSocietyID:    soc.SocietyID,
		})
		if vErr != nil {
			return demoSeedSummary{}, fmt.Errorf("create demo vessel %d: %w", i, vErr)
		}
		vessels = append(vessels, v)
	}

	// Create auction session with active fencing token for sample allocations.
	sessionID := common.NewID("ses")
	if err := pools.WithTenant(ctx, ten.TenantID, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO auction.sessions (
				session_id, tenant_id, floor_id, session_code, auction_mode,
				leader_device_id, fencing_token, lease_expires_at, status
			) VALUES ($1,$2,$3,'DEMO-SES-01','ENGLISH','demo-cli',1,$4,'OPEN')
		`, sessionID, ten.TenantID, ten.DefaultFloorID, now.Add(90*time.Minute))
		return err
	}); err != nil {
		return demoSeedSummary{}, fmt.Errorf("create demo session: %w", err)
	}

	tempOK := 2.4
	tempHigh := 12.8
	counts := map[string]int{}
	allocCount := 0

	// 1. WEIGHED_PENDING_INSPECTION (2 lots)
	for i := 0; i < 2; i++ {
		if _, err := lotSvc.WeighLot(ctx, weighC, lots.WeighLotInput{
			VesselID: vessels[i].VesselID, FishermanID: fishermen[i].FishermanID, SpeciesID: speciesList[i].SpeciesID,
			TotalBoxes: 6, NetGrams: 150000, CoreTempC: tempOK, FloorID: ten.DefaultFloorID,
		}); err != nil {
			return demoSeedSummary{}, err
		}
		counts["WEIGHED_PENDING_INSPECTION"]++
	}

	// 2. OPEN_FOR_AUCTION (2 lots)
	for i := 2; i < 4; i++ {
		lot, err := lotSvc.WeighLot(ctx, weighC, lots.WeighLotInput{
			VesselID: vessels[i].VesselID, FishermanID: fishermen[i].FishermanID, SpeciesID: speciesList[i%len(speciesList)].SpeciesID,
			TotalBoxes: 8, NetGrams: 200000, CoreTempC: tempOK, FloorID: ten.DefaultFloorID,
		})
		if err != nil {
			return demoSeedSummary{}, err
		}
		if _, err := lotSvc.InspectLot(ctx, inspC, lot.LotID, lots.InspectLotInput{
			Grade: "A_EXPORT", CoreTempC: &tempOK, Notes: "Demo quality pass",
		}); err != nil {
			return demoSeedSummary{}, err
		}
		counts["OPEN_FOR_AUCTION"]++
	}

	// 3. BLOCKED_UNFIT (1 lot)
	lotUnfit, err := lotSvc.WeighLot(ctx, weighC, lots.WeighLotInput{
		VesselID: vessels[4].VesselID, FishermanID: fishermen[4].FishermanID, SpeciesID: speciesList[4].SpeciesID,
		TotalBoxes: 4, NetGrams: 100000, CoreTempC: tempHigh, FloorID: ten.DefaultFloorID,
	})
	if err != nil {
		return demoSeedSummary{}, err
	}
	if _, err := lotSvc.InspectLot(ctx, inspC, lotUnfit.LotID, lots.InspectLotInput{
		Grade: "REJECTED_UNFIT", CoreTempC: &tempHigh, Notes: "Core temperature exceeded cold-chain limit (demo)",
	}); err != nil {
		return demoSeedSummary{}, err
	}
	counts["BLOCKED_UNFIT"]++

	// 4. WITHDRAWN (1 lot)
	lotWdr, err := lotSvc.WeighLot(ctx, weighC, lots.WeighLotInput{
		VesselID: vessels[5].VesselID, FishermanID: fishermen[5].FishermanID, SpeciesID: speciesList[3].SpeciesID,
		TotalBoxes: 3, NetGrams: 75000, CoreTempC: tempOK, FloorID: ten.DefaultFloorID,
	})
	if err != nil {
		return demoSeedSummary{}, err
	}
	if _, err := lotSvc.WithdrawLot(ctx, weighC, lotWdr.LotID, "Demo fisherman withdrew prior to bidding"); err != nil {
		return demoSeedSummary{}, err
	}
	counts["WITHDRAWN"]++

	// 5. VOIDED (1 lot)
	lotVoid, err := lotSvc.WeighLot(ctx, weighC, lots.WeighLotInput{
		VesselID: vessels[6].VesselID, FishermanID: fishermen[6].FishermanID, SpeciesID: speciesList[3].SpeciesID,
		TotalBoxes: 2, NetGrams: 50000, CoreTempC: tempOK, FloorID: ten.DefaultFloorID,
	})
	if err != nil {
		return demoSeedSummary{}, err
	}
	if _, err := lotSvc.RequestVoidLot(ctx, weighC, lotVoid.LotID, "Demo duplicate tag entry"); err != nil {
		return demoSeedSummary{}, err
	}
	if _, err := lotSvc.ApproveVoidLot(ctx, adminC, lotVoid.LotID); err != nil {
		return demoSeedSummary{}, err
	}
	counts["VOIDED"]++

	// 6. PARTIALLY_SOLD (1 lot)
	lotPart, err := lotSvc.WeighLot(ctx, weighC, lots.WeighLotInput{
		VesselID: vessels[7].VesselID, FishermanID: fishermen[7].FishermanID, SpeciesID: speciesList[0].SpeciesID,
		TotalBoxes: 10, NetGrams: 250000, CoreTempC: tempOK, FloorID: ten.DefaultFloorID,
	})
	if err != nil {
		return demoSeedSummary{}, err
	}
	if _, err := lotSvc.InspectLot(ctx, inspC, lotPart.LotID, lots.InspectLotInput{
		Grade: "A_EXPORT", CoreTempC: &tempOK, Notes: "Demo prime grade",
	}); err != nil {
		return demoSeedSummary{}, err
	}
	if _, err := aucSvc.AllocateLot(ctx, auctC, lotPart.LotID, auction.AllocateLotInput{
		SessionID: sessionID, FloorID: ten.DefaultFloorID, AuctioneerLicenceID: lic.LicenceID,
		BuyerID: buyers[0].BuyerID, BoxesAllocated: 4, PricePerKgPaise: 72000,
		FencingToken: 1, IdempotencyKey: "demo-alloc-part-1", HammerOverrideReason: "Demo floor opening allocation",
	}); err != nil {
		return demoSeedSummary{}, err
	}
	counts["PARTIALLY_SOLD"]++
	allocCount++

	// 7. SOLD (3 lots allocated across all 3 buyers for realistic Section 22 export)
	for i := 0; i < 3; i++ {
		lotSold, err := lotSvc.WeighLot(ctx, weighC, lots.WeighLotInput{
			VesselID: vessels[8+i].VesselID, FishermanID: fishermen[8+i].FishermanID, SpeciesID: speciesList[i].SpeciesID,
			TotalBoxes: 5, NetGrams: 125000, CoreTempC: tempOK, FloorID: ten.DefaultFloorID,
		})
		if err != nil {
			return demoSeedSummary{}, err
		}
		if _, err := lotSvc.InspectLot(ctx, inspC, lotSold.LotID, lots.InspectLotInput{
			Grade: "A_EXPORT", CoreTempC: &tempOK, Notes: "Demo export lot",
		}); err != nil {
			return demoSeedSummary{}, err
		}
		price := speciesList[i].FloorPricePaisePerKg + 5000
		if _, err := aucSvc.AllocateLot(ctx, auctC, lotSold.LotID, auction.AllocateLotInput{
			SessionID: sessionID, FloorID: ten.DefaultFloorID, AuctioneerLicenceID: lic.LicenceID,
			BuyerID: buyers[i].BuyerID, BoxesAllocated: 5, PricePerKgPaise: price,
			FencingToken: 1, IdempotencyKey: fmt.Sprintf("demo-alloc-sold-%d", i+1), HammerOverrideReason: "Demo completed hammer allocation",
		}); err != nil {
			return demoSeedSummary{}, err
		}
		counts["SOLD"]++
		allocCount++
	}

	return demoSeedSummary{
		TenantID:         ten.TenantID,
		Slug:             ten.Slug,
		ShortCode:        ten.ShortCode,
		BuyersCount:      len(buyers),
		FishermenCount:   len(fishermen),
		VesselsCount:     len(vessels),
		SpeciesCount:     len(speciesList),
		LotsByStatus:     counts,
		AllocationsCount: allocCount,
		Users: []string{
			fmt.Sprintf("SUPER_ADMIN %s (%s)", super.Phone, super.FullName),
			fmt.Sprintf("HARBOUR_ADMIN %s (%s)", adminU.PhoneE164, adminU.FullName),
			fmt.Sprintf("LICENSED_AUCTIONEER %s (%s)", auctU.PhoneE164, auctU.FullName),
			fmt.Sprintf("WEIGHING_OPERATOR %s (%s)", weighU.PhoneE164, weighU.FullName),
			fmt.Sprintf("AUTHORIZED_INSPECTOR %s (%s)", inspU.PhoneE164, inspU.FullName),
			fmt.Sprintf("ACCOUNTANT %s (%s)", acctU.PhoneE164, acctU.FullName),
		},
	}, nil
}
