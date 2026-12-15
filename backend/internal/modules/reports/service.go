package reports

import (
	"context"
	"encoding/csv"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/domain/businessday"
	"github.com/harbouros/backend/internal/domain/gst"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/rbac"
)

type Service struct {
	Pools *db.Pools
	Now   func() time.Time
}

func NewService(pools *db.Pools) *Service {
	return &Service{Pools: pools, Now: time.Now}
}

type SalesReportRow struct {
	AllocationID      string `json:"allocationId"`
	BusinessDate      string `json:"businessDate"`
	LotCode           string `json:"lotCode"`
	SpeciesCode       string `json:"speciesCode"`
	BuyerName         string `json:"buyerName"`
	BoxesAllocated    int    `json:"boxesAllocated"`
	GramsAllocated    int64  `json:"gramsAllocated"`
	PricePerKgPaise   int64  `json:"pricePerKgPaise"`
	HammerPaise       int64  `json:"hammerPaise"`
	FishermanNetPaise int64  `json:"fishermanNetPaise"`
	BonusEscrowPaise  int64  `json:"bonusEscrowPaise"`
	BuyerPayablePaise int64  `json:"buyerPayablePaise"`
	CreatedAt         string `json:"createdAt"`
}

type SalesReportPage struct {
	FromDate   string           `json:"fromDate"`
	ToDate     string           `json:"toDate"`
	Items      []SalesReportRow `json:"items"`
	NextCursor string           `json:"nextCursor,omitempty"`
	HasMore    bool             `json:"hasMore"`
}

func (s *Service) validateRange(fromDate, toDate string) (string, string, error) {
	if strings.TrimSpace(fromDate) == "" || strings.TrimSpace(toDate) == "" {
		return "", "", common.ErrBadRequest("DATE_RANGE_REQUIRED", "from and to business dates (YYYY-MM-DD) are required")
	}
	now := time.Now()
	if s.Now != nil {
		now = s.Now()
	}
	rng, err := businessday.ResolveReportRange(fromDate, toDate, nil, now)
	if err != nil {
		return "", "", common.ErrBadRequest("INVALID_DATE_RANGE", err.Error())
	}
	return rng.FromDate, rng.ToDate, nil
}

// ValidateDateRange checks from/to bounds in memory without touching PostgreSQL.
func (s *Service) ValidateDateRange(fromDate, toDate string) error {
	_, _, err := s.validateRange(fromDate, toDate)
	return err
}

// GetSalesReport returns keyset-paginated sales rows strictly bounded to <=92 business days and SQL role-filtered.
func (s *Service) GetSalesReport(ctx context.Context, claims auth.SessionClaims, fromDate, toDate, cursor string, limit int) (SalesReportPage, error) {
	from, to, err := s.validateRange(fromDate, toDate)
	if err != nil {
		return SalesReportPage{}, err
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	var curCreated, curID string
	if cursor != "" {
		if parts := strings.SplitN(cursor, "|", 2); len(parts) == 2 {
			curCreated, curID = parts[0], parts[1]
		}
	}

	page := SalesReportPage{FromDate: from, ToDate: to}
	err = s.Pools.WithTenant(ctx, claims.TenantID, true, func(tx pgx.Tx) error {
		args := []any{claims.TenantID, from, to}
		conds := []string{"a.tenant_id = $1", "COALESCE(l.business_date, substr(a.created_at,1,10)) >= $2", "COALESCE(l.business_date, substr(a.created_at,1,10)) <= $3"}
		nextArg := func(v any) string {
			args = append(args, v)
			return fmt.Sprintf("$%d", len(args))
		}
		switch rbac.Role(claims.Role) {
		case rbac.RoleFishermanBoatOwner:
			conds = append(conds, "l.fisherman_id = "+nextArg(claims.EntityRefID))
		case rbac.RoleWholesaleBuyer:
			conds = append(conds, "a.buyer_id = "+nextArg(claims.EntityRefID))
		}
		if curCreated != "" && curID != "" {
			p1 := nextArg(curCreated)
			p2 := nextArg(curID)
			conds = append(conds, fmt.Sprintf("(a.created_at, a.allocation_id) < (%s, %s)", p1, p2))
		}
		limP := nextArg(limit + 1)

		q := fmt.Sprintf(`
			SELECT a.allocation_id, COALESCE(l.business_date, substr(a.created_at,1,10)),
			       l.lot_code, sp.code, b.buyer_name, a.boxes_allocated, a.grams_allocated,
			       a.price_per_kg_paise, a.hammer_paise, a.fisherman_net_paise,
			       a.bonus_escrow_paise, a.buyer_payable_paise, a.created_at
			FROM auction.sale_allocations a
			JOIN auction.lots l ON l.lot_id = a.lot_id AND l.tenant_id = a.tenant_id
			JOIN harbour.species sp ON sp.species_id = l.species_id AND sp.tenant_id = a.tenant_id
			JOIN harbour.buyers b ON b.buyer_id = a.buyer_id AND b.tenant_id = a.tenant_id
			WHERE %s
			ORDER BY a.created_at DESC, a.allocation_id DESC
			LIMIT %s
		`, strings.Join(conds, " AND "), limP)

		rows, err := tx.Query(ctx, q, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		items := make([]SalesReportRow, 0, limit)
		for rows.Next() {
			var r SalesReportRow
			if err := rows.Scan(&r.AllocationID, &r.BusinessDate, &r.LotCode, &r.SpeciesCode, &r.BuyerName,
				&r.BoxesAllocated, &r.GramsAllocated, &r.PricePerKgPaise, &r.HammerPaise,
				&r.FishermanNetPaise, &r.BonusEscrowPaise, &r.BuyerPayablePaise, &r.CreatedAt); err != nil {
				return err
			}
			items = append(items, r)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if len(items) > limit {
			page.HasMore = true
			items = items[:limit]
			last := items[len(items)-1]
			page.NextCursor = last.CreatedAt + "|" + last.AllocationID
		}
		page.Items = items
		return nil
	})
	return page, err
}

func neutralizeFormula(s string) string {
	if len(s) > 0 && strings.ContainsRune("=+-@\t\r", rune(s[0])) {
		return "'" + s
	}
	return s
}

// StreamSalesReportCSV streams business-date-bounded sales directly to w without buffering the whole result set.
func (s *Service) StreamSalesReportCSV(ctx context.Context, claims auth.SessionClaims, fromDate, toDate string, w io.Writer) error {
	from, to, err := s.validateRange(fromDate, toDate)
	if err != nil {
		return err
	}
	return s.Pools.WithTenant(ctx, claims.TenantID, true, func(tx pgx.Tx) error {
		args := []any{claims.TenantID, from, to}
		conds := []string{"a.tenant_id = $1", "COALESCE(l.business_date, substr(a.created_at,1,10)) >= $2", "COALESCE(l.business_date, substr(a.created_at,1,10)) <= $3"}
		switch rbac.Role(claims.Role) {
		case rbac.RoleFishermanBoatOwner:
			args = append(args, claims.EntityRefID)
			conds = append(conds, fmt.Sprintf("l.fisherman_id = $%d", len(args)))
		case rbac.RoleWholesaleBuyer:
			args = append(args, claims.EntityRefID)
			conds = append(conds, fmt.Sprintf("a.buyer_id = $%d", len(args)))
		}
		q := fmt.Sprintf(`
			SELECT a.allocation_id, COALESCE(l.business_date, substr(a.created_at,1,10)),
			       l.lot_code, sp.code, b.buyer_name, a.boxes_allocated, a.grams_allocated,
			       a.price_per_kg_paise, a.hammer_paise, a.fisherman_net_paise,
			       a.bonus_escrow_paise, a.buyer_payable_paise
			FROM auction.sale_allocations a
			JOIN auction.lots l ON l.lot_id = a.lot_id AND l.tenant_id = a.tenant_id
			JOIN harbour.species sp ON sp.species_id = l.species_id AND sp.tenant_id = a.tenant_id
			JOIN harbour.buyers b ON b.buyer_id = a.buyer_id AND b.tenant_id = a.tenant_id
			WHERE %s
			ORDER BY a.created_at ASC, a.allocation_id ASC
		`, strings.Join(conds, " AND "))

		rows, err := tx.Query(ctx, q, args...)
		if err != nil {
			return err
		}
		defer rows.Close()

		cw := csv.NewWriter(w)
		if err := cw.Write([]string{
			"Allocation_ID", "Business_Date", "Lot_Code", "Species", "Buyer",
			"Boxes", "Net_Kg", "Price_Per_Kg_INR", "Hammer_INR", "Fisherman_Net_INR", "Bonus_Escrow_INR", "Buyer_Payable_INR",
		}); err != nil {
			return err
		}
		rowBuf := make([]string, 12)
		rowCount := 0
		for rows.Next() {
			var id, bDate, lotCode, spCode, buyerName string
			var boxes int
			var grams, price, hammer, fNet, bon, bPay int64
			if err := rows.Scan(&id, &bDate, &lotCode, &spCode, &buyerName, &boxes, &grams, &price, &hammer, &fNet, &bon, &bPay); err != nil {
				return err
			}
			rowBuf[0] = neutralizeFormula(id)
			rowBuf[1] = bDate
			rowBuf[2] = neutralizeFormula(lotCode)
			rowBuf[3] = neutralizeFormula(spCode)
			rowBuf[4] = neutralizeFormula(buyerName)
			rowBuf[5] = strconv.Itoa(boxes)
			rowBuf[6] = strconv.FormatFloat(float64(grams)/1000.0, 'f', 3, 64)
			rowBuf[7] = gst.FormatPaiseDecimal(price)
			rowBuf[8] = gst.FormatPaiseDecimal(hammer)
			rowBuf[9] = gst.FormatPaiseDecimal(fNet)
			rowBuf[10] = gst.FormatPaiseDecimal(bon)
			rowBuf[11] = gst.FormatPaiseDecimal(bPay)
			if err := cw.Write(rowBuf); err != nil {
				return err
			}
			rowCount++
			if rowCount&127 == 0 {
				cw.Flush()
				if err := cw.Error(); err != nil {
					return err
				}
			}
		}
		cw.Flush()
		if err := cw.Error(); err != nil {
			return err
		}
		return rows.Err()
	})
}
