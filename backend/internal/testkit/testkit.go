// Package testkit provides deterministic Go testing models, domain builders,
// controllable clocks, and financial/RLS invariant assertors backed by real PostgreSQL 16.
package testkit

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/config"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/auction"
	"github.com/harbouros/backend/internal/modules/billing"
	"github.com/harbouros/backend/internal/modules/bonuses"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/identity"
	"github.com/harbouros/backend/internal/modules/ledger"
	"github.com/harbouros/backend/internal/modules/lots"
	"github.com/harbouros/backend/internal/modules/masterdata"
	"github.com/harbouros/backend/internal/modules/notifications"
	"github.com/harbouros/backend/internal/modules/payments"
	"github.com/harbouros/backend/internal/modules/payouts"
	"github.com/harbouros/backend/internal/modules/reports"
	"github.com/harbouros/backend/internal/modules/tenancy"
	"github.com/harbouros/backend/internal/rbac"
	"github.com/harbouros/backend/internal/sse"
	"github.com/harbouros/backend/internal/testdb"
)

// Clock is a goroutine-safe controllable clock for deterministic IST business-day,
// Dutch auction, JWT expiration, and grace-period tests.
type Clock struct {
	mu  sync.RWMutex
	now time.Time
}

func NewClock(initial time.Time) *Clock {
	return &Clock{now: initial.UTC()}
}

func (c *Clock) Now() time.Time {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.now
}

func (c *Clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func (c *Clock) Set(t time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = t.UTC()
}

// HarbourEnv wires all 12 Go domain services against an isolated real PostgreSQL 16 database.
type HarbourEnv struct {
	T             *testing.T
	Harness       *testdb.Harness
	Pools         *db.Pools
	Cfg           config.Config
	Clock         *Clock
	Hub           *sse.Hub
	Identity      *identity.Service
	Tenancy       *tenancy.Service
	Masterdata    *masterdata.Service
	Lots          *lots.Service
	Ledger        *ledger.Service
	Auction       *auction.Service
	Payouts       *payouts.Service
	Payments      *payments.Service
	Bonuses       *bonuses.Service
	Notifications *notifications.Service
	Billing       *billing.Service
	Reports       *reports.Service
}

// NewEnv boots a fresh migrated PostgreSQL 16 schema with strict harbour_app FORCE RLS
// and returns all wired Go services sharing a deterministic clock.
func NewEnv(t *testing.T) *HarbourEnv {
	t.Helper()
	h := testdb.New(t)
	cfg := config.Config{
		AppEnv:                   "test",
		Port:                     8080,
		DemoMode:                 false,
		OTPDevEcho:               true,
		JWTSecret:                strings.Repeat("j", 40),
		QRSigningSecret:          strings.Repeat("q", 40),
		PaymentsWebhookSecret:    strings.Repeat("p", 40),
		BankNodalWebhookSecret:   strings.Repeat("n", 40),
		AppEncryptionKey:         strings.Repeat("a", 64),
		PaymentsProvider:         "local_test",
		SMSProvider:              "console",
		MSG91SenderID:            "HARBOS",
		MSG91OTPTemplateID:       "TPL-OTP-01",
		MSG91LotSoldTemplateID:   "TPL-SOLD-01",
		MSG91PayoutTemplateID:    "TPL-PAY-01",
		SSEHeartbeatSeconds:      1,
		DefaultTimezone:          "Asia/Kolkata",
		BankVerificationProvider: "manual_only",
	}
	// Default clock: 2026-06-15 06:00 IST (00:30 UTC) — classic harbour morning auction time
	clk := NewClock(time.Date(2026, 6, 15, 0, 30, 0, 0, time.UTC))
	hub := sse.NewHub(1*time.Second, 256)

	env := &HarbourEnv{
		T:             t,
		Harness:       h,
		Pools:         h.Pools,
		Cfg:           cfg,
		Clock:         clk,
		Hub:           hub,
		Identity:      identity.NewService(h.Pools, cfg),
		Tenancy:       tenancy.NewService(h.Pools),
		Masterdata:    masterdata.NewService(h.Pools),
		Lots:          lots.NewService(h.Pools, cfg.QRSigningSecret),
		Ledger:        ledger.NewService(h.Pools),
		Auction:       auction.NewService(h.Pools, hub),
		Payouts:       payouts.NewService(h.Pools, cfg.AppEncryptionKey),
		Payments:      payments.NewService(h.Pools, cfg),
		Bonuses:       bonuses.NewService(h.Pools),
		Notifications: notifications.NewService(h.Pools, cfg, nil),
		Billing:       billing.NewService(h.Pools),
		Reports:       reports.NewService(h.Pools),
	}
	nowFn := clk.Now
	env.Identity.Now = nowFn
	env.Tenancy.Now = nowFn
	env.Masterdata.Now = nowFn
	env.Lots.Now = nowFn
	env.Ledger.Now = nowFn
	env.Auction.Now = nowFn
	env.Payouts.Now = nowFn
	env.Payments.Now = nowFn
	env.Bonuses.Now = nowFn
	env.Notifications.Now = nowFn
	env.Billing.Now = nowFn
	env.Reports.Now = nowFn
	return env
}

// SeededHarbour holds ready-to-use domain entities for rapid, readable module tests.
type SeededHarbour struct {
	SuperAdminClaims auth.SessionClaims
	AdminClaims      auth.SessionClaims
	Accountant1      auth.SessionClaims
	Accountant2      auth.SessionClaims
	WeigherClaims    auth.SessionClaims
	InspectorClaims  auth.SessionClaims
	AuctioneerClaims auth.SessionClaims
	BuyerKLClaims    auth.SessionClaims
	Fisher1Claims    auth.SessionClaims
	Tenant           tenancy.TenantView
	FloorA           string
	Species          masterdata.Species
	Society          masterdata.Society
	Fisher1          masterdata.Fisherman
	Fisher2          masterdata.Fisherman
	Vessel1          masterdata.Vessel
	Vessel2          masterdata.Vessel
	BuyerKL          masterdata.Buyer
	BuyerTN          masterdata.Buyer
	Licence          masterdata.AuctioneerLicence
}

// SeedStandardHarbour bootstraps a realistic Kerala harbour with 2 floors, 2 fishermen/vessels,
// 2 buyers (KL intra-state & TN inter-state), species, licence, and role-scoped claims.
func (e *HarbourEnv) SeedStandardHarbour(slug, shortCode string) SeededHarbour {
	e.T.Helper()
	ctx := context.Background()

	sa, err := e.Tenancy.BootstrapSuperAdmin(ctx, tenancy.BootstrapAdminInput{
		PhoneE164: "+919800000001", FullName: "Platform Commissioner", SupervisorPIN: "112233",
	})
	if err != nil {
		e.T.Fatalf("SeedStandardHarbour bootstrap: %v", err)
	}
	saClaims := auth.SessionClaims{
		Sub: sa.UserID, TenantID: sa.TenantID, Role: string(rbac.RoleSuperAdmin),
		FullName: "Platform Commissioner", PhoneE164: "+919800000001",
	}

	ten, err := e.Tenancy.CreateTenant(ctx, sa.UserID, tenancy.CreateTenantInput{
		ShortCode: shortCode, Slug: slug, NameEn: "Test Harbour " + shortCode,
		Timezone: "Asia/Kolkata", GSTIN: "32AABCS9901K1ZB", StateCode: "32",
		FloorEnforcement: "BLOCK", MonthlyFeePaise: 2500000,
	})
	if err != nil {
		e.T.Fatalf("SeedStandardHarbour create tenant: %v", err)
	}

	mkOp := func(phone, name string, role rbac.Role, entityRef, pin string) auth.SessionClaims {
		op, err := e.Tenancy.CreateOperator(ctx, ten.TenantID, sa.UserID, rbac.RoleSuperAdmin, ten.TenantID, tenancy.CreateOperatorInput{
			PhoneE164: phone, FullName: name, Role: string(role), EntityRefID: entityRef, SupervisorPIN: pin,
		})
		if err != nil {
			e.T.Fatalf("SeedStandardHarbour create operator %s: %v", role, err)
		}
		return auth.SessionClaims{
			Sub: op.UserID, TenantID: ten.TenantID, Role: string(role),
			FullName: name, PhoneE164: phone, EntityRefID: entityRef,
		}
	}

	adminClaims := mkOp("+919810000001", "Harbour Admin", rbac.RoleHarbourAdmin, "", "998877")
	acct1 := mkOp("+919810000002", "Accountant One", rbac.RoleAccountant, "", "445566")
	acct2 := mkOp("+919810000003", "Accountant Two", rbac.RoleAccountant, "", "778899")
	weigher := mkOp("+919810000004", "Dock Weigher", rbac.RoleWeighingOperator, "", "")
	inspector := mkOp("+919810000005", "QC Inspector", rbac.RoleAuthorizedInspector, "", "")
	auct := mkOp("+919810000006", "Chief Auctioneer", rbac.RoleLicensedAuctioneer, "", "")

	soc, err := e.Masterdata.CreateSociety(ctx, ten.TenantID, adminClaims.Sub, adminClaims.Role, "Coastal Co-op", "", "SOC-"+shortCode)
	if err != nil {
		e.T.Fatalf("create society: %v", err)
	}
	sp, err := e.Masterdata.CreateSpecies(ctx, ten.TenantID, adminClaims.Sub, adminClaims.Role, masterdata.CreateSpeciesInput{
		Code: "SEER", NameEn: "King Fish", NameMl: "നെയ്മീൻ", FloorPricePaisePerKg: 40000,
	})
	if err != nil {
		e.T.Fatalf("create species: %v", err)
	}
	f1, err := e.Masterdata.CreateFisherman(ctx, ten.TenantID, adminClaims.Sub, adminClaims.Role, masterdata.CreateFishermanInput{
		FullName: "Rajan Fisher", PhoneE164: "+919820000001", CoopSocietyID: soc.SocietyID,
	})
	if err != nil {
		e.T.Fatalf("create fisher1: %v", err)
	}
	f2, err := e.Masterdata.CreateFisherman(ctx, ten.TenantID, adminClaims.Sub, adminClaims.Role, masterdata.CreateFishermanInput{
		FullName: "Suresh Fisher", PhoneE164: "+919820000002", CoopSocietyID: soc.SocietyID,
	})
	if err != nil {
		e.T.Fatalf("create fisher2: %v", err)
	}
	v1, err := e.Masterdata.CreateVessel(ctx, ten.TenantID, adminClaims.Sub, adminClaims.Role, masterdata.CreateVesselInput{
		RegistrationNo: "KL-01-" + shortCode + "1", VesselNameEn: "Sea Star", OwnerFishermanID: f1.FishermanID,
	})
	if err != nil {
		e.T.Fatalf("create vessel1: %v", err)
	}
	v2, err := e.Masterdata.CreateVessel(ctx, ten.TenantID, adminClaims.Sub, adminClaims.Role, masterdata.CreateVesselInput{
		RegistrationNo: "KL-01-" + shortCode + "2", VesselNameEn: "Blue Wave", OwnerFishermanID: f2.FishermanID,
	})
	if err != nil {
		e.T.Fatalf("create vessel2: %v", err)
	}
	bKL, err := e.Masterdata.CreateBuyer(ctx, ten.TenantID, adminClaims.Sub, adminClaims.Role, masterdata.CreateBuyerInput{
		BuyerName: "Kerala Marine Exports", PaddleNo: 101, GSTIN: "32AABCS9901K1ZB", StateCode: "32",
		EscrowBalancePaise: 50000000, ApprovedCreditPaise: 50000000,
	})
	if err != nil {
		e.T.Fatalf("create buyerKL: %v", err)
	}
	bTN, err := e.Masterdata.CreateBuyer(ctx, ten.TenantID, adminClaims.Sub, adminClaims.Role, masterdata.CreateBuyerInput{
		BuyerName: "Tamil Nadu Seafoods", PaddleNo: 102, StateCode: "33",
		EscrowBalancePaise: 50000000, ApprovedCreditPaise: 50000000,
	})
	if err != nil {
		e.T.Fatalf("create buyerTN: %v", err)
	}
	lic, err := e.Masterdata.CreateAuctioneerLicence(ctx, ten.TenantID, adminClaims.Sub, adminClaims.Role, masterdata.CreateLicenceInput{
		AuctioneerUserID: auct.Sub, LicenceNo: "LIC-" + shortCode + "-01", ValidFrom: "2026-01-01", ValidUntil: "2026-12-31",
	})
	if err != nil {
		e.T.Fatalf("create licence: %v", err)
	}

	buyerKLClaims := mkOp("+919810000007", "Buyer KL User", rbac.RoleWholesaleBuyer, bKL.BuyerID, "")
	fisher1Claims := mkOp("+919810000008", "Fisher One User", rbac.RoleFishermanBoatOwner, f1.FishermanID, "")

	return SeededHarbour{
		SuperAdminClaims: saClaims,
		AdminClaims:      adminClaims,
		Accountant1:      acct1,
		Accountant2:      acct2,
		WeigherClaims:    weigher,
		InspectorClaims:  inspector,
		AuctioneerClaims: auct,
		BuyerKLClaims:    buyerKLClaims,
		Fisher1Claims:    fisher1Claims,
		Tenant:           ten,
		FloorA:           ten.DefaultFloorID,
		Species:          sp,
		Society:          soc,
		Fisher1:          f1,
		Fisher2:          f2,
		Vessel1:          v1,
		Vessel2:          v2,
		BuyerKL:          bKL,
		BuyerTN:          bTN,
		Licence:          lic,
	}
}

// AssertAppErr verifies an error is a typed common.AppError with exact HTTP status and code.
func AssertAppErr(t *testing.T, err error, wantStatus int, wantCode string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected AppError(%d, %s), got nil", wantStatus, wantCode)
	}
	ae, ok := common.AsAppError(err)
	if !ok {
		t.Fatalf("expected *common.AppError(%d, %s), got %T: %v", wantStatus, wantCode, err, err)
	}
	if ae.Status != wantStatus || (wantCode != "" && ae.Code != wantCode) {
		t.Fatalf("expected AppError(%d, %s), got AppError(%d, %s): %s", wantStatus, wantCode, ae.Status, ae.Code, ae.Message)
	}
}

// AssertLedgerInvariants verifies both double-entry balance (SUM(debit)==SUM(credit) per journal)
// and full SHA-256 ledger hash chain continuity for a tenant.
func (e *HarbourEnv) AssertLedgerInvariants(tenantID string) {
	e.T.Helper()
	ctx := context.Background()

	ver, err := e.Ledger.VerifyChain(ctx, tenantID)
	if err != nil || !ver.Verified {
		e.T.Fatalf("ledger SHA-256 chain verification failed: err=%v res=%+v", err, ver)
	}

	err = e.Pools.WithTenant(ctx, tenantID, true, func(tx pgx.Tx) error {
		var unbalanced int
		if err := tx.QueryRow(ctx, `
			SELECT count(*) FROM (
				SELECT journal_id
				FROM ledger.entries
				WHERE tenant_id = $1
				GROUP BY journal_id
				HAVING SUM(CASE WHEN entry_side = 'DEBIT' THEN amount_paise ELSE 0 END)
				    <> SUM(CASE WHEN entry_side = 'CREDIT' THEN amount_paise ELSE 0 END)
			) bad
		`, tenantID).Scan(&unbalanced); err != nil {
			return err
		}
		if unbalanced != 0 {
			e.T.Fatalf("found %d unbalanced double-entry journals for tenant %s", unbalanced, tenantID)
		}
		return nil
	})
	if err != nil {
		e.T.Fatalf("check double-entry balance: %v", err)
	}
}

// EnableHybridGSTPolicy updates a tenant's active commission policy to HYBRID with recorded legal sign-off.
func (e *HarbourEnv) EnableHybridGSTPolicy(tenantID string) {
	e.T.Helper()
	err := e.Pools.WithPlatform(context.Background(), false, func(tx pgx.Tx) error {
		_, err := tx.Exec(context.Background(), `
			UPDATE core.commission_policies
			SET commercial_mode = 'HYBRID', buyer_fee_bps = 100, gst_rate_bps = 1800,
			    legal_signoff_ref = 'GO-KL-2026-TEST', legal_signoff_date = '2026-04-01'
			WHERE tenant_id = $1
		`, tenantID)
		return err
	})
	if err != nil {
		e.T.Fatalf("EnableHybridGSTPolicy: %v", err)
	}
}
