package httpserver

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/modules/masterdata"
	"github.com/harbouros/backend/internal/modules/tenancy"
	"github.com/harbouros/backend/internal/rbac"
	"github.com/harbouros/backend/internal/testdb"
)

// TestPhase2_SwallowedErrorFailureInjection_AuctionEnrich proves enrichDutchStopResponse
// propagates errors from buildLiveAuctionFloorView, auction.live_floor_bids, and
// harbour.buyers.active_holds_paise instead of swallowing them into partial HTTP 201 payloads.
func TestPhase2_SwallowedErrorFailureInjection_AuctionEnrich(t *testing.T) {
	h := testdb.New(t)
	cfg, err := config.Parse(func(k string) string {
		switch k {
		case "APP_ENV":
			return "test"
		case "JWT_SECRET":
			return "test-jwt-secret-key-at-least-32-chars-0001"
		case "QR_SIGNING_SECRET":
			return "test-qr-secret-key-at-least-32-chars-0002"
		case "PAYMENTS_WEBHOOK_SECRET":
			return "test-pay-secret-key-at-least-32-chars-0003"
		case "BANK_NODAL_WEBHOOK_SECRET":
			return "test-nodal-secret-key-at-least-32-chars-0004"
		case "APP_ENCRYPTION_KEY":
			return "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
		default:
			return ""
		}
	})
	if err != nil {
		t.Fatalf("config.Parse: %v", err)
	}
	srv := New(cfg, h.Pools, nil)
	ctx := context.Background()

	sa, err := srv.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
		PhoneE164: "+919805000001", FullName: "Super Fault",
	})
	if err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	ten, err := srv.Tenancy.CreateTenant(ctx, sa.UserID, tenancy.CreateTenantInput{
		ShortCode: "FLT", Slug: "fault-auction", NameEn: "Fault Harbour",
		Timezone: "Asia/Kolkata", GSTIN: "32AABCS9951K1ZB", StateCode: "32",
		FloorEnforcement: "BLOCK", MonthlyFeePaise: 2500000,
	})
	if err != nil {
		t.Fatalf("create tenant: %v", err)
	}
	admin, err := srv.Tenancy.CreateOperator(ctx, ten.TenantID, sa.UserID, rbac.RoleSuperAdmin, ten.TenantID, tenancy.CreateOperatorInput{
		PhoneE164: "+919805000002", FullName: "Admin Fault", Role: string(rbac.RoleHarbourAdmin),
	})
	if err != nil {
		t.Fatalf("create admin: %v", err)
	}
	adminClaims := tenancyClaims(ten.TenantID, admin.UserID, string(rbac.RoleHarbourAdmin), "Admin Fault", "+919805000002")

	// 1. Missing floor error must propagate from buildLiveAuctionFloorView
	if _, err := srv.enrichDutchStopResponse(ctx, ten.TenantID, auction.StopDutchResult{
		FloorID: "nonexistent-floor", BidID: "nonexistent-bid", BuyerID: "nonexistent-buyer",
	}); err == nil {
		t.Fatal("expected enrichDutchStopResponse to propagate floor lookup error")
	}

	// 2. Missing bid in auction.live_floor_bids must propagate (not swallow into empty winningBid)
	if _, err := srv.enrichDutchStopResponse(ctx, ten.TenantID, auction.StopDutchResult{
		FloorID: ten.DefaultFloorID, BidID: "nonexistent-bid", BuyerID: "nonexistent-buyer",
		ServerNowUTCIso: time.Now().UTC().Format(time.RFC3339),
	}); err == nil {
		t.Fatal("expected enrichDutchStopResponse to propagate missing auction.live_floor_bids error")
	}

	// 3. Real row in auction.live_floor_bids + missing buyer ID must hit & propagate harbour.buyers active_holds_paise error
	soc, err := srv.Masterdata.CreateSociety(ctx, ten.TenantID, admin.UserID, string(rbac.RoleHarbourAdmin), "Fault Co-op", "", "FC-01")
	if err != nil {
		t.Fatalf("create society: %v", err)
	}
	sp, err := srv.Masterdata.CreateSpecies(ctx, ten.TenantID, admin.UserID, string(rbac.RoleHarbourAdmin), masterdata.CreateSpeciesInput{
		Code: "SEER", NameEn: "Seer", FloorPricePaisePerKg: 30000,
	})
	if err != nil {
		t.Fatalf("create species: %v", err)
	}
	f1, err := srv.Masterdata.CreateFisherman(ctx, ten.TenantID, admin.UserID, string(rbac.RoleHarbourAdmin), masterdata.CreateFishermanInput{
		FullName: "Fault Fisher", PhoneE164: "+919805000010", CoopSocietyID: soc.SocietyID,
	})
	if err != nil {
		t.Fatalf("create fisherman: %v", err)
	}
	v1, err := srv.Masterdata.CreateVessel(ctx, ten.TenantID, admin.UserID, string(rbac.RoleHarbourAdmin), masterdata.CreateVesselInput{
		RegistrationNo: "KL-FLT-01", VesselNameEn: "Fault Boat", OwnerFishermanID: f1.FishermanID,
	})
	if err != nil {
		t.Fatalf("create vessel: %v", err)
	}
	b1, err := srv.Masterdata.CreateBuyer(ctx, ten.TenantID, admin.UserID, string(rbac.RoleHarbourAdmin), masterdata.CreateBuyerInput{
		BuyerName: "Fault Buyer", PaddleNo: 7, GSTIN: "32AABCS9951K1ZB", StateCode: "32",
		EscrowBalancePaise: 5000000, ApprovedCreditPaise: 5000000,
	})
	if err != nil {
		t.Fatalf("create buyer: %v", err)
	}
	lot, err := srv.Lots.WeighLot(ctx, adminClaims, lots.WeighLotInput{
		VesselID: v1.VesselID, SpeciesID: sp.SpeciesID, TotalBoxes: 5, NetGrams: 50000, CoreTempC: 2.0,
	})
	if err != nil {
		t.Fatalf("weigh lot: %v", err)
	}
	const realBidID = "bid_fault_real_01"
	if err := h.Pools.WithTenant(ctx, ten.TenantID, false, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO auction.live_floor_bids (
				bid_id, tenant_id, lot_id, buyer_id, paddle_no, buyer_name,
				boxes_requested, price_per_kg_paise, hold_paise, status,
				submitted_by_user_id, submitted_by_name, created_at
			) VALUES ($1,$2,$3,$4,7,'Fault Buyer',5,35000,1750000,'ACTIVE',$5,'Admin Fault',$6)
		`, realBidID, ten.TenantID, lot.LotID, b1.BuyerID, admin.UserID, time.Now().UTC().Format(time.RFC3339))
		return err
	}); err != nil {
		t.Fatalf("insert live_floor_bid: %v", err)
	}
	if _, err := srv.enrichDutchStopResponse(ctx, ten.TenantID, auction.StopDutchResult{
		FloorID: ten.DefaultFloorID, BidID: realBidID, BuyerID: "buyer_missing_for_hold_query",
		ServerNowUTCIso: time.Now().UTC().Format(time.RFC3339),
	}); err == nil || !strings.Contains(err.Error(), "no rows") {
		t.Fatalf("expected enrichDutchStopResponse to propagate harbour.buyers no-rows error, got: %v", err)
	}
}

func tenancyClaims(tenantID, userID, role, fullName, phone string) auth.SessionClaims {
	return auth.SessionClaims{
		Sub: userID, TenantID: tenantID, Role: role, FullName: fullName, PhoneE164: phone,
	}
}
