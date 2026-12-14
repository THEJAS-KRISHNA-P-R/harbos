package masterdata_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/harbouros/backend/internal/modules/masterdata"
	"github.com/harbouros/backend/internal/testkit"
)

func TestMasterdataValidationDuplicatesAndListing(t *testing.T) {
	env := testkit.NewEnv(t)
	h := env.SeedStandardHarbour("master-harbour", "MDH")
	ctx := context.Background()

	t.Run("lists active species and rejects invalid floor price or empty code", func(t *testing.T) {
		list, err := env.Masterdata.ListSpecies(ctx, h.Tenant.TenantID)
		if err != nil || len(list) != 1 || list[0].Code != "SEER" {
			t.Fatalf("ListSpecies unexpected: err=%v list=%+v", err, list)
		}
		_, err = env.Masterdata.CreateSpecies(ctx, h.Tenant.TenantID, h.AdminClaims.Sub, h.AdminClaims.Role, masterdata.CreateSpeciesInput{
			Code: "TUNA", NameEn: "Negative Price", FloorPricePaisePerKg: -100,
		})
		testkit.AssertAppErr(t, err, http.StatusBadRequest, "")
		_, err = env.Masterdata.CreateSpecies(ctx, h.Tenant.TenantID, h.AdminClaims.Sub, h.AdminClaims.Role, masterdata.CreateSpeciesInput{
			Code: "", NameEn: "Missing Code", FloorPricePaisePerKg: 10000,
		})
		testkit.AssertAppErr(t, err, http.StatusBadRequest, "")
	})

	t.Run("creates fisherman with payable and bonus escrow accounts and validates buyer GSTIN", func(t *testing.T) {
		f, err := env.Masterdata.CreateFisherman(ctx, h.Tenant.TenantID, h.AdminClaims.Sub, h.AdminClaims.Role, masterdata.CreateFishermanInput{
			FullName: "Antony Boat Owner", PhoneE164: "+919820000099", CoopSocietyID: h.Society.SocietyID,
		})
		if err != nil || f.PayableAccountID == "" || f.BonusEscrowAccountID == "" {
			t.Fatalf("expected ledger accounts provisioned for fisherman, got err=%v f=%+v", err, f)
		}
		_, err = env.Masterdata.CreateBuyer(ctx, h.Tenant.TenantID, h.AdminClaims.Sub, h.AdminClaims.Role, masterdata.CreateBuyerInput{
			BuyerName: "Bad GSTIN Co", PaddleNo: 200, GSTIN: "NOT-A-VALID-GSTIN",
		})
		testkit.AssertAppErr(t, err, http.StatusBadRequest, "INVALID_GSTIN")
	})

	t.Run("rejects invalid licence validity window", func(t *testing.T) {
		_, err := env.Masterdata.CreateAuctioneerLicence(ctx, h.Tenant.TenantID, h.AdminClaims.Sub, h.AdminClaims.Role, masterdata.CreateLicenceInput{
			AuctioneerUserID: h.AuctioneerClaims.Sub, LicenceNo: "BAD-LIC", ValidFrom: "2026-12-31", ValidUntil: "2026-01-01",
		})
		testkit.AssertAppErr(t, err, http.StatusUnprocessableEntity, "LICENCE_TERM_EXCEEDS_ACT16_S5")
	})
}
