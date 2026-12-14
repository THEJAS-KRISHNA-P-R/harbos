package lots

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/rbac"
)

type Service struct {
	Pools          *db.Pools
	QRSigningKey   string
	Now            func() time.Time
}

func NewService(pools *db.Pools, qrSigningKey string) *Service {
	return &Service{Pools: pools, QRSigningKey: qrSigningKey, Now: time.Now}
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func (s *Service) signTag(payload string) string {
	mac := hmac.New(sha256.New, []byte(s.QRSigningKey))
	mac.Write([]byte(payload))
	return hex.EncodeToString(mac.Sum(nil))[:32]
}

type LotView struct {
	LotID                  string   `json:"lotId"`
	TenantID               string   `json:"tenantId"`
	LotCode                string   `json:"lotCode"`
	VesselID               string   `json:"vesselId"`
	FishermanID            string   `json:"fishermanId"`
	SpeciesID              string   `json:"speciesId"`
	SaleUnitType           string   `json:"saleUnitType"`
	TotalBoxes             int      `json:"totalBoxes"`
	AvailableBoxes         int      `json:"availableBoxes"`
	NetGrams               int64    `json:"netGrams"`
	AvailableGrams         int64    `json:"availableGrams"`
	CoreTempC              float64  `json:"coreTempC"`
	InspectionGrade        *string  `json:"inspectionGrade,omitempty"`
	InspectionNotes        string   `json:"inspectionNotes"`
	WeightSource           string   `json:"weightSource"`
	QRSignature            string   `json:"qrSignature"`
	Status                 string   `json:"status"`
	BusinessDate           string   `json:"businessDate"`
	FloorID                *string  `json:"floorId,omitempty"`
	CreatedAt              string   `json:"createdAt"`
	OriginalNetGrams       *int64   `json:"originalNetGrams,omitempty"`
	WeightCorrectionReason *string  `json:"weightCorrectionReason,omitempty"`
	VoidRequestedBy        *string  `json:"voidRequestedByUserId,omitempty"`
	VoidApprovedBy         *string  `json:"voidApprovedByUserId,omitempty"`
	VoidReason             *string  `json:"voidReason,omitempty"`
	WithdrawnReason        *string  `json:"withdrawnReason,omitempty"`
	UnsoldResolution       *string  `json:"unsoldResolution,omitempty"`
}

type WeighLotInput struct {
	VesselID     string  `json:"vesselId"`
	FishermanID  string  `json:"fishermanId"`
	SpeciesID    string  `json:"speciesId"`
	SaleUnitType string  `json:"saleUnitType"`
	TotalBoxes   int     `json:"totalBoxes"`
	NetGrams     int64   `json:"netGrams"`
	CoreTempC    float64 `json:"coreTempC"`
	WeightSource string  `json:"weightSource"`
	FloorID      string  `json:"floorId"`
}

func (s *Service) WeighLot(ctx context.Context, claims auth.SessionClaims, in WeighLotInput) (LotView, error) {
	if strings.TrimSpace(in.VesselID) == "" || strings.TrimSpace(in.SpeciesID) == "" || in.TotalBoxes <= 0 || in.NetGrams <= 0 {
		return LotView{}, common.ErrBadRequest("INVALID_INPUT", "vesselId, speciesId, positive totalBoxes and netGrams are required")
	}
	unitType := strings.TrimSpace(in.SaleUnitType)
	if unitType == "" {
		unitType = "WEIGHT_KG"
	}
	wSrc := strings.TrimSpace(in.WeightSource)
	if wSrc == "" {
		wSrc = "MANUAL"
	}
	now := s.now().UTC()
	var out LotView

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}

		// Resolve fisherman from vessel if omitted
		fishermanID := strings.TrimSpace(in.FishermanID)
		var ownerID string
		if err := tx.QueryRow(ctx, `SELECT owner_fisherman_id FROM harbour.vessels WHERE vessel_id = $1 AND tenant_id = $2`, in.VesselID, claims.TenantID).Scan(&ownerID); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("VESSEL_NOT_FOUND", "Vessel not found")
			}
			return err
		}
		if fishermanID == "" {
			fishermanID = ownerID
		}

		bDate := tr.BusinessDate(now)
		dayCode := strings.ReplaceAll(bDate, "-", "")

		var seq int
		if err := tx.QueryRow(ctx, `
			INSERT INTO auction.lot_daily_counters (tenant_id, day_code, last_seq, updated_at)
			VALUES ($1, $2, 1, $3)
			ON CONFLICT (tenant_id, day_code)
			DO UPDATE SET last_seq = auction.lot_daily_counters.last_seq + 1, updated_at = EXCLUDED.updated_at
			RETURNING last_seq
		`, claims.TenantID, dayCode, now).Scan(&seq); err != nil {
			return err
		}

		lotID := common.NewID("lot")
		lotCode := fmt.Sprintf("LOT-%s-%s-%04d", tr.ShortCode, dayCode, seq)
		qrSig := s.signTag(fmt.Sprintf("%s|%s|%d|%d", claims.TenantID, lotCode, in.TotalBoxes, in.NetGrams))
		nowISO := common.NowUTCISO(now)

		var flrPtr *string
		if strings.TrimSpace(in.FloorID) != "" {
			f := strings.TrimSpace(in.FloorID)
			flrPtr = &f
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO auction.lots (
				lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
				sale_unit_type, total_boxes, available_boxes, net_grams, available_grams,
				core_temp_c, inspection_notes, weight_source, qr_signature, status,
				created_at, weighed_by_user_id, business_date, floor_id
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$9,$10,'',$11,$12,'WEIGHED_PENDING_INSPECTION',$13,$14,$15,$16)
		`, lotID, claims.TenantID, lotCode, in.VesselID, fishermanID, in.SpeciesID,
			unitType, in.TotalBoxes, in.NetGrams, in.CoreTempC, wSrc, qrSig, nowISO, claims.Sub, bDate, flrPtr); err != nil {
			return err
		}

		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "LOT_WEIGHED", "LOT", lotID, map[string]any{
			"lotCode": lotCode, "totalBoxes": in.TotalBoxes, "netGrams": in.NetGrams, "businessDate": bDate,
		}, now); err != nil {
			return err
		}

		out = LotView{
			LotID: lotID, TenantID: claims.TenantID, LotCode: lotCode, VesselID: in.VesselID,
			FishermanID: fishermanID, SpeciesID: in.SpeciesID, SaleUnitType: unitType,
			TotalBoxes: in.TotalBoxes, AvailableBoxes: in.TotalBoxes, NetGrams: in.NetGrams,
			AvailableGrams: in.NetGrams, CoreTempC: in.CoreTempC, WeightSource: wSrc,
			QRSignature: qrSig, Status: "WEIGHED_PENDING_INSPECTION", BusinessDate: bDate,
			FloorID: flrPtr, CreatedAt: nowISO,
		}
		return nil
	})
	return out, err
}

type InspectLotInput struct {
	Grade     string   `json:"grade"`
	CoreTempC *float64 `json:"coreTempC"`
	Notes     string   `json:"notes"`
}

func (s *Service) InspectLot(ctx context.Context, claims auth.SessionClaims, lotID string, in InspectLotInput) (LotView, error) {
	grade := strings.TrimSpace(in.Grade)
	nextStatus := "OPEN_FOR_AUCTION"
	switch grade {
	case "A_EXPORT", "A_DOMESTIC", "B_PROCESS":
		nextStatus = "OPEN_FOR_AUCTION"
	case "REJECTED_UNFIT":
		nextStatus = "BLOCKED_UNFIT"
	default:
		return LotView{}, common.ErrBadRequest("INVALID_GRADE", "grade must be A_EXPORT, A_DOMESTIC, B_PROCESS, or REJECTED_UNFIT")
	}
	now := s.now().UTC()
	var out LotView

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		var curStatus string
		var curTemp float64
		if err := tx.QueryRow(ctx, `SELECT status, core_temp_c FROM auction.lots WHERE lot_id = $1 AND tenant_id = $2 FOR UPDATE`, lotID, claims.TenantID).Scan(&curStatus, &curTemp); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("LOT_NOT_FOUND", "Lot not found")
			}
			return err
		}
		if curStatus != "WEIGHED_PENDING_INSPECTION" {
			return common.ErrConflict("INVALID_LOT_STATE", "Only WEIGHED_PENDING_INSPECTION lots can be inspected")
		}
		temp := curTemp
		if in.CoreTempC != nil {
			temp = *in.CoreTempC
		}
		if _, err := tx.Exec(ctx, `
			UPDATE auction.lots
			SET inspection_grade = $1, inspection_notes = $2, core_temp_c = $3,
			    inspected_by_user_id = $4, status = $5
			WHERE lot_id = $6 AND tenant_id = $7
		`, grade, strings.TrimSpace(in.Notes), temp, claims.Sub, nextStatus, lotID, claims.TenantID); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "LOT_INSPECTED", "LOT", lotID, map[string]any{
			"grade": grade, "status": nextStatus, "coreTempC": temp,
		}, now); err != nil {
			return err
		}
		return loadLotInTx(ctx, tx, claims.TenantID, lotID, &out)
	})
	return out, err
}

// RequestVoidLot initiates two-person void approval before any sale allocation exists.
func (s *Service) RequestVoidLot(ctx context.Context, claims auth.SessionClaims, lotID, reason string) (LotView, error) {
	reason = strings.TrimSpace(reason)
	if len(reason) < 5 {
		return LotView{}, common.ErrBadRequest("REASON_REQUIRED", "Void reason must be at least 5 characters")
	}
	now := s.now().UTC()
	var out LotView
	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		if err := assertNoAllocationsInTx(ctx, tx, claims.TenantID, lotID, "LOT_VOID_BLOCKED_AFTER_SALE"); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE auction.lots
			SET void_requested_by_user_id = $1, void_requested_at = $2, void_reason = $3
			WHERE lot_id = $4 AND tenant_id = $5
		`, claims.Sub, common.NowUTCISO(now), reason, lotID, claims.TenantID); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "LOT_VOID_REQUESTED", "LOT", lotID, map[string]any{"reason": reason}, now); err != nil {
			return err
		}
		return loadLotInTx(ctx, tx, claims.TenantID, lotID, &out)
	})
	return out, err
}

// ApproveVoidLot completes two-person approval (approver != requester), marks VOIDED, and reprints QR tag as VOID.
func (s *Service) ApproveVoidLot(ctx context.Context, claims auth.SessionClaims, lotID string) (LotView, error) {
	now := s.now().UTC()
	var out LotView
	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		if err := assertNoAllocationsInTx(ctx, tx, claims.TenantID, lotID, "LOT_VOID_BLOCKED_AFTER_SALE"); err != nil {
			return err
		}
		var lotCode string
		var reqBy *string
		if err := tx.QueryRow(ctx, `SELECT lot_code, void_requested_by_user_id FROM auction.lots WHERE lot_id = $1 AND tenant_id = $2 FOR UPDATE`, lotID, claims.TenantID).Scan(&lotCode, &reqBy); err != nil {
			return common.ErrNotFound("LOT_NOT_FOUND", "Lot not found")
		}
		if reqBy == nil || *reqBy == "" {
			return common.ErrConflict("VOID_REQUEST_REQUIRED", "A void request must be initiated before second-person approval")
		}
		if *reqBy == claims.Sub {
			return common.ErrForbidden("TWO_PERSON_APPROVAL_REQUIRED", "Approver must be a different operator from requester")
		}
		voidTag := "VOID:" + s.signTag("VOID|"+claims.TenantID+"|"+lotCode+"|"+common.NowUTCISO(now))
		if _, err := tx.Exec(ctx, `
			UPDATE auction.lots
			SET status = 'VOIDED', void_approved_by_user_id = $1, voided_at = $2,
			    available_boxes = 0, available_grams = 0, qr_signature = $3
			WHERE lot_id = $4 AND tenant_id = $5
		`, claims.Sub, common.NowUTCISO(now), voidTag, lotID, claims.TenantID); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "LOT_VOIDED", "LOT", lotID, map[string]any{
			"requestedBy": *reqBy, "reprintedVoidTag": voidTag,
		}, now); err != nil {
			return err
		}
		return loadLotInTx(ctx, tx, claims.TenantID, lotID, &out)
	})
	return out, err
}

func (s *Service) WithdrawLot(ctx context.Context, claims auth.SessionClaims, lotID, reason string) (LotView, error) {
	reason = strings.TrimSpace(reason)
	if len(reason) < 5 {
		return LotView{}, common.ErrBadRequest("REASON_REQUIRED", "Withdrawal reason must be at least 5 characters")
	}
	now := s.now().UTC()
	var out LotView
	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		if err := assertNoAllocationsInTx(ctx, tx, claims.TenantID, lotID, "LOT_WITHDRAW_BLOCKED_AFTER_SALE"); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE auction.lots
			SET status = 'WITHDRAWN', withdrawn_by_user_id = $1, withdrawn_at = $2,
			    withdrawn_reason = $3, available_boxes = 0, available_grams = 0
			WHERE lot_id = $4 AND tenant_id = $5
		`, claims.Sub, common.NowUTCISO(now), reason, lotID, claims.TenantID); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "LOT_WITHDRAWN", "LOT", lotID, map[string]any{"reason": reason}, now); err != nil {
			return err
		}
		return loadLotInTx(ctx, tx, claims.TenantID, lotID, &out)
	})
	return out, err
}

// CorrectWeight updates net_grams with full audit trail, strictly blocked after any sale allocation.
func (s *Service) CorrectWeight(ctx context.Context, claims auth.SessionClaims, lotID string, newNetGrams int64, reason string) (LotView, error) {
	reason = strings.TrimSpace(reason)
	if newNetGrams <= 0 || len(reason) < 5 {
		return LotView{}, common.ErrBadRequest("INVALID_INPUT", "positive newNetGrams and reason (>=5 chars) are required")
	}
	now := s.now().UTC()
	var out LotView
	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		if err := assertNoAllocationsInTx(ctx, tx, claims.TenantID, lotID, "WEIGHT_CORRECTION_BLOCKED"); err != nil {
			return err
		}
		var curGrams int64
		var origGrams *int64
		var lotCode string
		var totalBoxes int
		if err := tx.QueryRow(ctx, `SELECT lot_code, total_boxes, net_grams, original_net_grams FROM auction.lots WHERE lot_id = $1 AND tenant_id = $2 FOR UPDATE`, lotID, claims.TenantID).Scan(&lotCode, &totalBoxes, &curGrams, &origGrams); err != nil {
			return common.ErrNotFound("LOT_NOT_FOUND", "Lot not found")
		}
		baseline := curGrams
		if origGrams != nil {
			baseline = *origGrams
		}
		newSig := s.signTag(fmt.Sprintf("%s|%s|%d|%d", claims.TenantID, lotCode, totalBoxes, newNetGrams))
		if _, err := tx.Exec(ctx, `
			UPDATE auction.lots
			SET net_grams = $1, available_grams = $1, original_net_grams = $2,
			    weight_corrected_at = $3, weight_corrected_by_user_id = $4,
			    weight_correction_reason = $5, qr_signature = $6
			WHERE lot_id = $7 AND tenant_id = $8
		`, newNetGrams, baseline, common.NowUTCISO(now), claims.Sub, reason, newSig, lotID, claims.TenantID); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "LOT_WEIGHT_CORRECTED", "LOT", lotID, map[string]any{
			"previousGrams": curGrams, "newNetGrams": newNetGrams, "reason": reason,
		}, now); err != nil {
			return err
		}
		return loadLotInTx(ctx, tx, claims.TenantID, lotID, &out)
	})
	return out, err
}

func assertNoAllocationsInTx(ctx context.Context, tx pgx.Tx, tenantID, lotID, errCode string) error {
	var totalBoxes, availBoxes int
	var status string
	if err := tx.QueryRow(ctx, `SELECT status, total_boxes, available_boxes FROM auction.lots WHERE lot_id = $1 AND tenant_id = $2 FOR UPDATE`, lotID, tenantID).Scan(&status, &totalBoxes, &availBoxes); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return common.ErrNotFound("LOT_NOT_FOUND", "Lot not found")
		}
		return err
	}
	if status == "VOIDED" || status == "WITHDRAWN" {
		return common.ErrConflict("LOT_TERMINAL_STATE", "Lot is already in terminal state "+status)
	}
	var allocCount int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM auction.sale_allocations WHERE tenant_id = $1 AND lot_id = $2`, tenantID, lotID).Scan(&allocCount); err != nil {
		return err
	}
	if allocCount > 0 || availBoxes < totalBoxes {
		return common.ErrConflict(errCode, "Operation blocked because sale allocations already exist for this lot")
	}
	return nil
}

type LotPage struct {
	Items      []LotView `json:"items"`
	NextCursor string    `json:"nextCursor,omitempty"`
	HasMore    bool      `json:"hasMore"`
}

// ListLots returns keyset-paginated lots with SQL role filtering BEFORE LIMIT.
func (s *Service) ListLots(ctx context.Context, claims auth.SessionClaims, statusFilter, businessDate, cursor string, limit int) (LotPage, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	var curCreated, curLotID string
	if cursor != "" {
		if parts := strings.SplitN(cursor, "|", 2); len(parts) == 2 {
			curCreated, curLotID = parts[0], parts[1]
		}
	}

	var page LotPage
	err := s.Pools.WithTenant(ctx, claims.TenantID, true, func(tx pgx.Tx) error {
		role := rbac.Role(claims.Role)
		var args []any
		args = append(args, claims.TenantID)
		conds := []string{"tenant_id = $1"}
		nextArg := func(v any) string {
			args = append(args, v)
			return fmt.Sprintf("$%d", len(args))
		}
		// Role filtering in SQL BEFORE limit
		switch role {
		case rbac.RoleFishermanBoatOwner:
			conds = append(conds, "fisherman_id = "+nextArg(claims.EntityRefID))
		case rbac.RoleWholesaleBuyer:
			conds = append(conds, "status IN ('OPEN_FOR_AUCTION','PARTIALLY_SOLD')")
		}
		if strings.TrimSpace(statusFilter) != "" {
			conds = append(conds, "status = "+nextArg(strings.TrimSpace(statusFilter)))
		}
		if strings.TrimSpace(businessDate) != "" {
			conds = append(conds, "business_date = "+nextArg(strings.TrimSpace(businessDate)))
		}
		if curCreated != "" && curLotID != "" {
			p1 := nextArg(curCreated)
			p2 := nextArg(curLotID)
			conds = append(conds, fmt.Sprintf("(created_at, lot_id) < (%s, %s)", p1, p2))
		}
		limParam := nextArg(limit + 1)

		q := fmt.Sprintf(`
			SELECT lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
			       sale_unit_type, total_boxes, available_boxes, net_grams, available_grams,
			       core_temp_c, inspection_grade, inspection_notes, weight_source, qr_signature,
			       status, COALESCE(business_date,''), floor_id, created_at,
			       original_net_grams, weight_correction_reason, void_requested_by_user_id,
			       void_approved_by_user_id, void_reason, withdrawn_reason, unsold_resolution
			FROM auction.lots
			WHERE %s
			ORDER BY created_at DESC, lot_id DESC
			LIMIT %s
		`, strings.Join(conds, " AND "), limParam)

		rows, err := tx.Query(ctx, q, args...)
		if err != nil {
			return err
		}
		defer rows.Close()

		items := make([]LotView, 0, limit)
		for rows.Next() {
			var lv LotView
			if err := scanLotRow(rows, &lv); err != nil {
				return err
			}
			items = append(items, lv)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if len(items) > limit {
			page.HasMore = true
			items = items[:limit]
			last := items[len(items)-1]
			page.NextCursor = last.CreatedAt + "|" + last.LotID
		}
		page.Items = items
		return nil
	})
	return page, err
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanLotRow(r rowScanner, lv *LotView) error {
	return r.Scan(
		&lv.LotID, &lv.TenantID, &lv.LotCode, &lv.VesselID, &lv.FishermanID, &lv.SpeciesID,
		&lv.SaleUnitType, &lv.TotalBoxes, &lv.AvailableBoxes, &lv.NetGrams, &lv.AvailableGrams,
		&lv.CoreTempC, &lv.InspectionGrade, &lv.InspectionNotes, &lv.WeightSource, &lv.QRSignature,
		&lv.Status, &lv.BusinessDate, &lv.FloorID, &lv.CreatedAt,
		&lv.OriginalNetGrams, &lv.WeightCorrectionReason, &lv.VoidRequestedBy,
		&lv.VoidApprovedBy, &lv.VoidReason, &lv.WithdrawnReason, &lv.UnsoldResolution,
	)
}

func loadLotInTx(ctx context.Context, tx pgx.Tx, tenantID, lotID string, out *LotView) error {
	row := tx.QueryRow(ctx, `
		SELECT lot_id, tenant_id, lot_code, vessel_id, fisherman_id, species_id,
		       sale_unit_type, total_boxes, available_boxes, net_grams, available_grams,
		       core_temp_c, inspection_grade, inspection_notes, weight_source, qr_signature,
		       status, COALESCE(business_date,''), floor_id, created_at,
		       original_net_grams, weight_correction_reason, void_requested_by_user_id,
		       void_approved_by_user_id, void_reason, withdrawn_reason, unsold_resolution
		FROM auction.lots WHERE lot_id = $1 AND tenant_id = $2
	`, lotID, tenantID)
	return scanLotRow(row, out)
}
