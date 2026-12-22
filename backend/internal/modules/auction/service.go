package auction

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/domain/dutch"
	"github.com/harbouros/backend/internal/domain/money"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/modules/ledger"
	"github.com/harbouros/backend/internal/sse"
)

type Service struct {
	Pools *db.Pools
	Hub   *sse.Hub
	Now   func() time.Time
}

func NewService(pools *db.Pools, hub *sse.Hub) *Service {
	return &Service{Pools: pools, Hub: hub, Now: time.Now}
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func (s *Service) publish(tenantID, floorID, eventType string, payload map[string]any) {
	if s.Hub == nil {
		return
	}
	raw, _ := json.Marshal(payload)
	s.Hub.Publish(tenantID, floorID, eventType, string(raw))
}

type FloorView struct {
	FloorID              string  `json:"floorId"`
	TenantID             string  `json:"tenantId"`
	FloorCode            string  `json:"floorCode"`
	NameEn               string  `json:"nameEn"`
	NameMl               string  `json:"nameMl"`
	ActiveLotID          *string `json:"activeLotId,omitempty"`
	AuctionMode          string  `json:"auctionMode"`
	MinBidIncrementPaise int64   `json:"minBidIncrementPaise"`
	DutchStartPricePaise *int64  `json:"dutchStartPricePaise,omitempty"`
	DutchFloorPricePaise *int64  `json:"dutchFloorPricePaise,omitempty"`
	DutchStepPaise       *int64  `json:"dutchStepPaise,omitempty"`
	DutchIntervalSec     int     `json:"dutchIntervalSec"`
	DutchStartedAt       *string `json:"dutchStartedAt,omitempty"`
	DutchStoppedAt       *string `json:"dutchStoppedAt,omitempty"`
	DutchWinnerBidID     *string `json:"dutchWinnerBidId,omitempty"`
	SessionID            string  `json:"sessionId,omitempty"`
	FencingToken         int     `json:"fencingToken,omitempty"`
	ServerNowUTCIso      string  `json:"serverNowUtcIso"`
}

type CreateFloorInput struct {
	FloorCode            string `json:"floorCode"`
	NameEn               string `json:"nameEn"`
	NameMl               string `json:"nameMl"`
	AuctionMode          string `json:"auctionMode"`
	MinBidIncrementPaise int64  `json:"minBidIncrementPaise"`
	DutchIntervalSec     int    `json:"dutchIntervalSec"`
}

func (s *Service) CreateFloor(ctx context.Context, claims auth.SessionClaims, in CreateFloorInput) (FloorView, error) {
	code := strings.ToUpper(strings.TrimSpace(in.FloorCode))
	nameEn := strings.TrimSpace(in.NameEn)
	if code == "" || nameEn == "" {
		return FloorView{}, common.ErrBadRequest("INVALID_INPUT", "floorCode and nameEn are required")
	}
	nameMl := strings.TrimSpace(in.NameMl)
	if nameMl == "" {
		nameMl = nameEn
	}
	mode := strings.TrimSpace(in.AuctionMode)
	if mode == "" {
		mode = "HYBRID_REMOTE"
	}
	minInc := in.MinBidIncrementPaise
	if minInc <= 0 {
		minInc = 1000
	}
	intv := in.DutchIntervalSec
	if intv <= 0 {
		intv = 5
	}
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var out FloorView

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		flrID := common.NewID("flr")
		if _, err := tx.Exec(ctx, `
			INSERT INTO auction.floors (
				floor_id, tenant_id, floor_code, name_en, name_ml, auction_mode,
				min_bid_increment_paise, dutch_interval_sec, is_active, created_at, updated_at
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,$9,$9)
		`, flrID, claims.TenantID, code, nameEn, nameMl, mode, minInc, intv, nowISO); err != nil {
			return err
		}

		sessID := common.NewID("sess")
		sessCode := fmt.Sprintf("SESS-%s-%s", tr.ShortCode, code)
		if _, err := tx.Exec(ctx, `
			INSERT INTO auction.sessions (
				session_id, tenant_id, session_code, auction_mode, leader_device_id,
				fencing_token, lease_expires_at, dutch_start_price_paise, dutch_floor_price_paise, status, floor_id
			) VALUES ($1,$2,$3,$4,'system',1,$5,50000,20000,'OPEN',$6)
		`, sessID, claims.TenantID, sessCode, mode, common.NowUTCISO(now.Add(12*time.Hour)), flrID); err != nil {
			return err
		}

		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "AUCTION_FLOOR_CREATED", "FLOOR", flrID, map[string]any{
			"floorCode": code, "auctionMode": mode, "sessionId": sessID,
		}, now); err != nil {
			return err
		}
		out = FloorView{
			FloorID: flrID, TenantID: claims.TenantID, FloorCode: code, NameEn: nameEn, NameMl: nameMl,
			AuctionMode: mode, MinBidIncrementPaise: minInc, DutchIntervalSec: intv,
			SessionID: sessID, FencingToken: 1, ServerNowUTCIso: nowISO,
		}
		return nil
	})
	return out, err
}

func (s *Service) ListFloors(ctx context.Context, tenantID string) ([]FloorView, error) {
	nowISO := common.NowUTCISO(s.now())
	var out []FloorView
	err := s.Pools.WithTenant(ctx, tenantID, true, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT f.floor_id, f.tenant_id, f.floor_code, f.name_en, f.name_ml, f.active_lot_id,
			       f.auction_mode, f.min_bid_increment_paise, f.dutch_start_price_paise,
			       f.dutch_floor_price_paise, f.dutch_step_paise, f.dutch_interval_sec,
			       f.dutch_started_at, f.dutch_stopped_at, f.dutch_winner_bid_id,
			       COALESCE(s.session_id,''), COALESCE(s.fencing_token, 1)
			FROM auction.floors f
			LEFT JOIN LATERAL (
				SELECT session_id, fencing_token
				FROM auction.sessions
				WHERE tenant_id = f.tenant_id AND floor_id = f.floor_id AND status = 'OPEN'
				ORDER BY fencing_token DESC LIMIT 1
			) s ON true
			WHERE f.tenant_id = $1 AND f.is_active = true
			ORDER BY f.floor_code ASC
		`, tenantID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var v FloorView
			if err := rows.Scan(
				&v.FloorID, &v.TenantID, &v.FloorCode, &v.NameEn, &v.NameMl, &v.ActiveLotID,
				&v.AuctionMode, &v.MinBidIncrementPaise, &v.DutchStartPricePaise,
				&v.DutchFloorPricePaise, &v.DutchStepPaise, &v.DutchIntervalSec,
				&v.DutchStartedAt, &v.DutchStoppedAt, &v.DutchWinnerBidID,
				&v.SessionID, &v.FencingToken,
			); err != nil {
				return err
			}
			v.ServerNowUTCIso = nowISO
			out = append(out, v)
		}
		return rows.Err()
	})
	if out == nil {
		out = []FloorView{}
	}
	return out, err
}

func (s *Service) SetActiveLot(ctx context.Context, claims auth.SessionClaims, floorID, lotID, auctionMode string) (FloorView, error) {
	if strings.TrimSpace(floorID) == "" || strings.TrimSpace(lotID) == "" {
		return FloorView{}, common.ErrBadRequest("INVALID_INPUT", "floorId and lotId are required")
	}
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var out FloorView

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}
		var lotStatus string
		var inspGrade *string
		if err := tx.QueryRow(ctx, `SELECT status, inspection_grade FROM auction.lots WHERE lot_id = $1 AND tenant_id = $2 FOR UPDATE`, lotID, claims.TenantID).Scan(&lotStatus, &inspGrade); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("LOT_NOT_FOUND", "Lot not found")
			}
			return err
		}
		if inspGrade == nil || (lotStatus != "OPEN_FOR_AUCTION" && lotStatus != "PARTIALLY_SOLD") {
			return common.ErrConflict("LOT_NOT_INSPECTED", "Lot must be inspected and cleared (OPEN_FOR_AUCTION) before activating on a floor")
		}

		var curMode string
		if err := tx.QueryRow(ctx, `SELECT auction_mode FROM auction.floors WHERE floor_id = $1 AND tenant_id = $2 FOR UPDATE`, floorID, claims.TenantID).Scan(&curMode); err != nil {
			return common.ErrNotFound("FLOOR_NOT_FOUND", "Auction floor not found")
		}
		if strings.TrimSpace(auctionMode) != "" {
			curMode = strings.TrimSpace(auctionMode)
		}

		if _, err := tx.Exec(ctx, `
			UPDATE auction.floors
			SET active_lot_id = $1, auction_mode = $2,
			    dutch_started_at = NULL, dutch_stopped_at = NULL, dutch_winner_bid_id = NULL,
			    updated_at = $3
			WHERE floor_id = $4 AND tenant_id = $5
		`, lotID, curMode, nowISO, floorID, claims.TenantID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE auction.lots SET floor_id = $1 WHERE lot_id = $2 AND tenant_id = $3`, floorID, lotID, claims.TenantID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE auction.sessions SET active_lot_id = $1, auction_mode = $2 WHERE floor_id = $3 AND tenant_id = $4 AND status = 'OPEN'`, lotID, curMode, floorID, claims.TenantID); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "FLOOR_ACTIVE_LOT_SET", "FLOOR", floorID, map[string]any{
			"lotId": lotID, "auctionMode": curMode,
		}, now); err != nil {
			return err
		}
		return loadFloorViewInTx(ctx, tx, claims.TenantID, floorID, nowISO, &out)
	})
	if err == nil {
		s.publish(claims.TenantID, floorID, "FLOOR_ACTIVE_LOT_CHANGED", map[string]any{
			"floorId": floorID, "activeLotId": lotID, "auctionMode": out.AuctionMode, "serverNowUtcIso": nowISO,
		})
	}
	return out, err
}

func loadFloorViewInTx(ctx context.Context, tx pgx.Tx, tenantID, floorID, nowISO string, out *FloorView) error {
	err := tx.QueryRow(ctx, `
		SELECT f.floor_id, f.tenant_id, f.floor_code, f.name_en, f.name_ml, f.active_lot_id,
		       f.auction_mode, f.min_bid_increment_paise, f.dutch_start_price_paise,
		       f.dutch_floor_price_paise, f.dutch_step_paise, f.dutch_interval_sec,
		       f.dutch_started_at, f.dutch_stopped_at, f.dutch_winner_bid_id,
		       COALESCE(s.session_id,''), COALESCE(s.fencing_token, 1)
		FROM auction.floors f
		LEFT JOIN LATERAL (
			SELECT session_id, fencing_token
			FROM auction.sessions
			WHERE tenant_id = f.tenant_id AND floor_id = f.floor_id AND status = 'OPEN'
			ORDER BY fencing_token DESC LIMIT 1
		) s ON true
		WHERE f.floor_id = $1 AND f.tenant_id = $2
	`, floorID, tenantID).Scan(
		&out.FloorID, &out.TenantID, &out.FloorCode, &out.NameEn, &out.NameMl, &out.ActiveLotID,
		&out.AuctionMode, &out.MinBidIncrementPaise, &out.DutchStartPricePaise,
		&out.DutchFloorPricePaise, &out.DutchStepPaise, &out.DutchIntervalSec,
		&out.DutchStartedAt, &out.DutchStoppedAt, &out.DutchWinnerBidID,
		&out.SessionID, &out.FencingToken,
	)
	out.ServerNowUTCIso = nowISO
	return err
}

type PlaceBidInput struct {
	FloorID         string `json:"floorId"`
	LotID           string `json:"lotId"`
	BuyerID         string `json:"buyerId"`
	BoxesRequested  int    `json:"boxesRequested"`
	PricePerKgPaise int64  `json:"pricePerKgPaise"`
}

type BidResult struct {
	BidID           string `json:"bidId"`
	FloorID         string `json:"floorId"`
	LotID           string `json:"lotId"`
	BuyerID         string `json:"buyerId"`
	PricePerKgPaise int64  `json:"pricePerKgPaise"`
	BoxesRequested  int    `json:"boxesRequested"`
	HoldPaise       int64  `json:"holdPaise"`
	Status          string `json:"status"`
	FloorWarning    bool   `json:"floorWarning"`
	ServerNowUTCIso string `json:"serverNowUtcIso"`
}

// PlaceBid enforces all floor integrity invariants: active lot, inspected, open session,
// positive price, min increment over current high bid, floor price BLOCK/WARN, atomic buyer hold.
func (s *Service) PlaceBid(ctx context.Context, claims auth.SessionClaims, in PlaceBidInput) (BidResult, error) {
	if strings.TrimSpace(in.FloorID) == "" || strings.TrimSpace(in.LotID) == "" || strings.TrimSpace(in.BuyerID) == "" {
		return BidResult{}, common.ErrBadRequest("INVALID_INPUT", "floorId, lotId, and buyerId are required")
	}
	if in.PricePerKgPaise <= 0 {
		return BidResult{}, common.ErrBadRequest("INVALID_PRICE", "pricePerKgPaise must be strictly positive")
	}
	if in.BoxesRequested <= 0 {
		return BidResult{}, common.ErrBadRequest("INVALID_BOXES", "boxesRequested must be > 0")
	}
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var out BidResult

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}

		// 1. Lock floor & verify active lot + open session
		var activeLotID *string
		var floorMode string
		var minInc int64
		if err := tx.QueryRow(ctx, `
			SELECT active_lot_id, auction_mode, min_bid_increment_paise
			FROM auction.floors WHERE floor_id = $1 AND tenant_id = $2 FOR UPDATE
		`, in.FloorID, claims.TenantID).Scan(&activeLotID, &floorMode, &minInc); err != nil {
			return common.ErrNotFound("FLOOR_NOT_FOUND", "Auction floor not found")
		}
		if activeLotID == nil || *activeLotID != in.LotID {
			return common.ErrConflict("LOT_NOT_ACTIVE_ON_FLOOR", "Bid rejected: lot is not the active lot on this floor")
		}

		var openSess int
		if err := tx.QueryRow(ctx, `
			SELECT count(*) FROM auction.sessions
			WHERE tenant_id = $1 AND floor_id = $2 AND status = 'OPEN'
		`, claims.TenantID, in.FloorID).Scan(&openSess); err != nil {
			return err
		}
		if openSess == 0 {
			return common.ErrConflict("SESSION_NOT_OPEN", "Bid rejected: no open auction session on this floor")
		}

		// 2. Verify lot is inspected and cleared
		var lotStatus, speciesID string
		var inspGrade *string
		var totalBoxes, availBoxes int
		var netGrams int64
		if err := tx.QueryRow(ctx, `
			SELECT status, inspection_grade, species_id, total_boxes, available_boxes, net_grams
			FROM auction.lots WHERE lot_id = $1 AND tenant_id = $2 FOR UPDATE
		`, in.LotID, claims.TenantID).Scan(&lotStatus, &inspGrade, &speciesID, &totalBoxes, &availBoxes, &netGrams); err != nil {
			return common.ErrNotFound("LOT_NOT_FOUND", "Lot not found")
		}
		if inspGrade == nil || (lotStatus != "OPEN_FOR_AUCTION" && lotStatus != "PARTIALLY_SOLD") {
			return common.ErrConflict("LOT_NOT_INSPECTED", "Bid rejected: lot is not inspected and open for auction")
		}
		if in.BoxesRequested > availBoxes {
			return common.ErrUnprocessable("INSUFFICIENT_BOXES", "Requested boxes exceed available boxes")
		}

		// 3. Floor price enforcement (§19 BLOCK/WARN)
		var floorPrice int64
		if err := tx.QueryRow(ctx, `SELECT floor_price_paise_per_kg FROM harbour.species WHERE species_id = $1 AND tenant_id = $2`, speciesID, claims.TenantID).Scan(&floorPrice); err != nil {
			return err
		}
		floorWarn := false
		if floorPrice > 0 && in.PricePerKgPaise < floorPrice {
			if tr.FloorEnforcement == "BLOCK" {
				return common.ErrUnprocessable("BELOW_FLOOR_PRICE", fmt.Sprintf("Bid %d is below statutory floor price %d paise/kg", in.PricePerKgPaise, floorPrice))
			}
			if tr.FloorEnforcement == "WARN" {
				floorWarn = true
			}
		}

		// 4. English/Hybrid minimum increment check against current high ACTIVE bid
		var prevBidID, prevBuyerID string
		var prevPrice, prevHold int64
		hasPrev := false
		err = tx.QueryRow(ctx, `
			SELECT bid_id, buyer_id, price_per_kg_paise, hold_paise
			FROM auction.live_floor_bids
			WHERE tenant_id = $1 AND floor_id = $2 AND lot_id = $3 AND status = 'ACTIVE'
			ORDER BY price_per_kg_paise DESC, created_at ASC
			LIMIT 1 FOR UPDATE
		`, claims.TenantID, in.FloorID, in.LotID).Scan(&prevBidID, &prevBuyerID, &prevPrice, &prevHold)
		if err == nil {
			hasPrev = true
			if in.PricePerKgPaise < prevPrice+minInc {
				return common.ErrUnprocessable("BID_BELOW_INCREMENT", fmt.Sprintf("Bid must be at least %d paise/kg (high %d + min increment %d)", prevPrice+minInc, prevPrice, minInc))
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		// 5. Compute hold amount & verify buyer liquidity atomically
		gramsReq := (netGrams * int64(in.BoxesRequested)) / int64(totalBoxes)
		holdPaise := computeHammerPaise(gramsReq, in.PricePerKgPaise)

		// Release previous high bidder's hold first (handles same-buyer re-bid cleanly)
		if hasPrev {
			if _, err := tx.Exec(ctx, `UPDATE auction.live_floor_bids SET status = 'OUTBID', resolved_at = $1 WHERE bid_id = $2`, nowISO, prevBidID); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE harbour.buyers SET active_holds_paise = GREATEST(0, active_holds_paise - $1) WHERE buyer_id = $2 AND tenant_id = $3`, prevHold, prevBuyerID, claims.TenantID); err != nil {
				return err
			}
		}

		var buyerName string
		var paddleNo int
		var escrow, credit, unsettled, holds int64
		if err := tx.QueryRow(ctx, `
			SELECT buyer_name, paddle_no, escrow_balance_paise, approved_credit_paise, unsettled_payables_paise, active_holds_paise
			FROM harbour.buyers WHERE buyer_id = $1 AND tenant_id = $2 AND is_active = true FOR UPDATE
		`, in.BuyerID, claims.TenantID).Scan(&buyerName, &paddleNo, &escrow, &credit, &unsettled, &holds); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("BUYER_NOT_FOUND", "Active buyer not found")
			}
			return err
		}
		availableLiquidity := escrow + credit - unsettled - holds
		if availableLiquidity < holdPaise {
			return common.ErrUnprocessable("INSUFFICIENT_BUYER_LIQUIDITY", "Buyer escrow + credit limit cannot cover bid hold")
		}

		bidID := common.NewID("bid")
		if _, err := tx.Exec(ctx, `
			INSERT INTO auction.live_floor_bids (
				bid_id, tenant_id, lot_id, buyer_id, paddle_no, buyer_name, boxes_requested,
				price_per_kg_paise, hold_paise, status, submitted_by_user_id, submitted_by_name,
				created_at, floor_id
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'ACTIVE',$10,$11,$12,$13)
		`, bidID, claims.TenantID, in.LotID, in.BuyerID, paddleNo, buyerName, in.BoxesRequested,
			in.PricePerKgPaise, holdPaise, claims.Sub, claims.FullName, nowISO, in.FloorID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE harbour.buyers SET active_holds_paise = active_holds_paise + $1 WHERE buyer_id = $2 AND tenant_id = $3`, holdPaise, in.BuyerID, claims.TenantID); err != nil {
			return err
		}

		out = BidResult{
			BidID: bidID, FloorID: in.FloorID, LotID: in.LotID, BuyerID: in.BuyerID,
			PricePerKgPaise: in.PricePerKgPaise, BoxesRequested: in.BoxesRequested,
			HoldPaise: holdPaise, Status: "ACTIVE", FloorWarning: floorWarn, ServerNowUTCIso: nowISO,
		}
		return nil
	})
	if err == nil {
		s.publish(claims.TenantID, in.FloorID, "FLOOR_BID_PLACED", map[string]any{
			"bidId": out.BidID, "floorId": in.FloorID, "lotId": in.LotID, "buyerId": in.BuyerID,
			"pricePerKgPaise": out.PricePerKgPaise, "serverNowUtcIso": nowISO,
		})
	}
	return out, err
}

type StartDutchInput struct {
	FloorID         string `json:"floorId"`
	LotID           string `json:"lotId"`
	StartPricePaise int64  `json:"startPricePaise"`
	StepPaise       int64  `json:"stepPaise"`
	IntervalSec     int    `json:"intervalSec"`
}

func (s *Service) StartDutchClock(ctx context.Context, claims auth.SessionClaims, in StartDutchInput) (FloorView, error) {
	if strings.TrimSpace(in.FloorID) == "" || in.StartPricePaise <= 0 || in.StepPaise <= 0 || in.IntervalSec <= 0 {
		return FloorView{}, common.ErrBadRequest("INVALID_INPUT", "floorId, positive startPricePaise, stepPaise, and intervalSec are required")
	}
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var out FloorView

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}

		var activeLotID *string
		if err := tx.QueryRow(ctx, `SELECT active_lot_id FROM auction.floors WHERE floor_id = $1 AND tenant_id = $2 FOR UPDATE`, in.FloorID, claims.TenantID).Scan(&activeLotID); err != nil {
			return common.ErrNotFound("FLOOR_NOT_FOUND", "Floor not found")
		}
		lotID := strings.TrimSpace(in.LotID)
		if lotID == "" && activeLotID != nil {
			lotID = *activeLotID
		}
		if lotID == "" {
			return common.ErrConflict("NO_ACTIVE_LOT", "Set an active inspected lot on the floor before starting Dutch clock")
		}

		var lotStatus, speciesID string
		var inspGrade *string
		if err := tx.QueryRow(ctx, `SELECT status, inspection_grade, species_id FROM auction.lots WHERE lot_id = $1 AND tenant_id = $2`, lotID, claims.TenantID).Scan(&lotStatus, &inspGrade, &speciesID); err != nil {
			return common.ErrNotFound("LOT_NOT_FOUND", "Lot not found")
		}
		if inspGrade == nil || (lotStatus != "OPEN_FOR_AUCTION" && lotStatus != "PARTIALLY_SOLD") {
			return common.ErrConflict("LOT_NOT_INSPECTED", "Lot must be inspected and cleared before starting Dutch clock")
		}
		var floorPrice int64
		if err := tx.QueryRow(ctx, `SELECT floor_price_paise_per_kg FROM harbour.species WHERE species_id = $1 AND tenant_id = $2`, speciesID, claims.TenantID).Scan(&floorPrice); err != nil {
			return err
		}

		if _, err := tx.Exec(ctx, `
			UPDATE auction.floors
			SET active_lot_id = $1, auction_mode = 'DUTCH_CLOCK',
			    dutch_start_price_paise = $2, dutch_floor_price_paise = $3,
			    dutch_step_paise = $4, dutch_interval_sec = $5,
			    dutch_started_at = $6, dutch_stopped_at = NULL, dutch_winner_bid_id = NULL,
			    updated_at = $6
			WHERE floor_id = $7 AND tenant_id = $8
		`, lotID, in.StartPricePaise, floorPrice, in.StepPaise, in.IntervalSec, nowISO, in.FloorID, claims.TenantID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE auction.sessions SET auction_mode = 'DUTCH_CLOCK', active_lot_id = $1 WHERE floor_id = $2 AND tenant_id = $3 AND status = 'OPEN'`, lotID, in.FloorID, claims.TenantID); err != nil {
			return err
		}
		return loadFloorViewInTx(ctx, tx, claims.TenantID, in.FloorID, nowISO, &out)
	})
	if err == nil {
		s.publish(claims.TenantID, in.FloorID, "DUTCH_CLOCK_STARTED", map[string]any{
			"floorId": in.FloorID, "activeLotId": out.ActiveLotID, "startPricePaise": in.StartPricePaise,
			"stepPaise": in.StepPaise, "intervalSec": in.IntervalSec, "dutchStartedAt": nowISO, "serverNowUtcIso": nowISO,
		})
	}
	return out, err
}

type StopDutchInput struct {
	FloorID         string `json:"floorId"`
	BuyerID         string `json:"buyerId"`
	BoxesRequested  int    `json:"boxesRequested"`
	ClientPriceHint int64  `json:"clientPricePaise,omitempty"` // Explicitly IGNORED by server!
}

type StopDutchResult struct {
	BidID                   string `json:"bidId"`
	FloorID                 string `json:"floorId"`
	LotID                   string `json:"lotId"`
	BuyerID                 string `json:"buyerId"`
	ServerComputedPricePaise int64  `json:"serverComputedPricePaise"`
	ClampedAtFloor          bool   `json:"clampedAtFloor"`
	TicksElapsed            int64  `json:"ticksElapsed"`
	ServerNowUTCIso         string `json:"serverNowUtcIso"`
}

// StopDutchClock computes the price solely from the server clock & floor config, ignoring any client price,
// and awards the first valid stop atomically under `auction.floors FOR UPDATE`.
func (s *Service) StopDutchClock(ctx context.Context, claims auth.SessionClaims, in StopDutchInput) (StopDutchResult, error) {
	if strings.TrimSpace(in.FloorID) == "" || strings.TrimSpace(in.BuyerID) == "" {
		return StopDutchResult{}, common.ErrBadRequest("INVALID_INPUT", "floorId and buyerId are required")
	}
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var out StopDutchResult

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}

		// Atomic floor lock ensures strictly ONE concurrent Dutch stop wins!
		var activeLotID, startedAtStr, winnerBidID *string
		var startPrice, floorPrice, stepPrice *int64
		var intervalSec int
		if err := tx.QueryRow(ctx, `
			SELECT active_lot_id, dutch_start_price_paise, dutch_floor_price_paise,
			       dutch_step_paise, dutch_interval_sec, dutch_started_at, dutch_winner_bid_id
			FROM auction.floors
			WHERE floor_id = $1 AND tenant_id = $2
			FOR UPDATE
		`, in.FloorID, claims.TenantID).Scan(&activeLotID, &startPrice, &floorPrice, &stepPrice, &intervalSec, &startedAtStr, &winnerBidID); err != nil {
			return common.ErrNotFound("FLOOR_NOT_FOUND", "Floor not found")
		}
		if activeLotID == nil || startedAtStr == nil || startPrice == nil || stepPrice == nil {
			return common.ErrConflict("DUTCH_NOT_RUNNING", "Dutch clock is not currently running on this floor")
		}
		if winnerBidID != nil && *winnerBidID != "" {
			return common.ErrConflict("DUTCH_ALREADY_STOPPED", "Dutch clock has already been won by another buyer")
		}
		startedAt, err := time.Parse(time.RFC3339Nano, *startedAtStr)
		if err != nil {
			return fmt.Errorf("parse dutch_started_at: %w", err)
		}
		fp := int64(0)
		if floorPrice != nil {
			fp = *floorPrice
		}
		// Server-authoritative Dutch price computation (ClientPriceHint is strictly ignored!)
		quote := dutch.ComputePrice(dutch.ClockParams{
			StartPricePaise:        *startPrice,
			StepPaise:              *stepPrice,
			IntervalSec:            intervalSec,
			StartedAt:              startedAt,
			Now:                    now,
			SpeciesFloorPricePaise: fp,
			FloorEnforcement:       dutch.FloorEnforcement(tr.FloorEnforcement),
		})

		var availBoxes, totalBoxes int
		var netGrams int64
		if err := tx.QueryRow(ctx, `SELECT total_boxes, available_boxes, net_grams FROM auction.lots WHERE lot_id = $1 AND tenant_id = $2 FOR UPDATE`, *activeLotID, claims.TenantID).Scan(&totalBoxes, &availBoxes, &netGrams); err != nil {
			return err
		}
		boxes := in.BoxesRequested
		if boxes <= 0 {
			boxes = availBoxes
		}
		if boxes > availBoxes {
			return common.ErrUnprocessable("INSUFFICIENT_BOXES", "Requested boxes exceed available boxes")
		}
		gramsReq := (netGrams * int64(boxes)) / int64(totalBoxes)
		holdPaise := computeHammerPaise(gramsReq, quote.CurrentPricePaise)

		var buyerName string
		var paddleNo int
		var escrow, credit, unsettled, holds int64
		if err := tx.QueryRow(ctx, `
			SELECT buyer_name, paddle_no, escrow_balance_paise, approved_credit_paise, unsettled_payables_paise, active_holds_paise
			FROM harbour.buyers WHERE buyer_id = $1 AND tenant_id = $2 AND is_active = true FOR UPDATE
		`, in.BuyerID, claims.TenantID).Scan(&buyerName, &paddleNo, &escrow, &credit, &unsettled, &holds); err != nil {
			return common.ErrNotFound("BUYER_NOT_FOUND", "Active buyer not found")
		}
		if escrow+credit-unsettled-holds < holdPaise {
			return common.ErrUnprocessable("INSUFFICIENT_BUYER_LIQUIDITY", "Buyer liquidity cannot cover Dutch stop")
		}

		bidID := common.NewID("bid")
		if _, err := tx.Exec(ctx, `
			INSERT INTO auction.live_floor_bids (
				bid_id, tenant_id, lot_id, buyer_id, paddle_no, buyer_name, boxes_requested,
				price_per_kg_paise, hold_paise, status, submitted_by_user_id, submitted_by_name,
				created_at, resolved_at, floor_id
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'WON',$10,$11,$12,$12,$13)
		`, bidID, claims.TenantID, *activeLotID, in.BuyerID, paddleNo, buyerName, boxes,
			quote.CurrentPricePaise, holdPaise, claims.Sub, claims.FullName, nowISO, in.FloorID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE harbour.buyers SET active_holds_paise = active_holds_paise + $1 WHERE buyer_id = $2 AND tenant_id = $3`, holdPaise, in.BuyerID, claims.TenantID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE auction.floors
			SET dutch_stopped_at = $1, dutch_winner_bid_id = $2, updated_at = $1
			WHERE floor_id = $3 AND tenant_id = $4
		`, nowISO, bidID, in.FloorID, claims.TenantID); err != nil {
			return err
		}
		out = StopDutchResult{
			BidID:                    bidID,
			FloorID:                  in.FloorID,
			LotID:                    *activeLotID,
			BuyerID:                  in.BuyerID,
			ServerComputedPricePaise: quote.CurrentPricePaise,
			ClampedAtFloor:           quote.ReachedFloor,
			TicksElapsed:             quote.ElapsedTicks,
			ServerNowUTCIso:          nowISO,
		}
		return nil
	})
	if err == nil {
		s.publish(claims.TenantID, in.FloorID, "DUTCH_CLOCK_STOPPED", map[string]any{
			"floorId": in.FloorID, "lotId": out.LotID, "winnerBidId": out.BidID, "buyerId": in.BuyerID,
			"serverComputedPricePaise": out.ServerComputedPricePaise, "serverNowUtcIso": nowISO,
		})
	}
	return out, err
}

type AllocateLotInput struct {
	SessionID            string `json:"sessionId"`
	FloorID              string `json:"floorId"`
	AuctioneerLicenceID  string `json:"auctioneerLicenceId"`
	BuyerID              string `json:"buyerId"`
	BoxesAllocated       int    `json:"boxesAllocated"`
	PricePerKgPaise      int64  `json:"pricePerKgPaise"`
	FencingToken         int    `json:"fencingToken"`
	IdempotencyKey       string `json:"idempotencyKey"`
	HammerOverrideReason string `json:"hammerOverrideReason,omitempty"`
}

type AllocationResult struct {
	AllocationID         string `json:"allocationId"`
	LotID                string `json:"lotId"`
	JournalID            string `json:"journalId"`
	BuyerID              string `json:"buyerId"`
	BoxesAllocated       int    `json:"boxesAllocated"`
	GramsAllocated       int64  `json:"gramsAllocated"`
	PricePerKgPaise      int64  `json:"pricePerKgPaise"`
	HammerPaise          int64  `json:"hammerPaise"`
	BuyerPayablePaise    int64  `json:"buyerPayablePaise"`
	FishermanNetPaise    int64  `json:"fishermanNetPaise"`
	BonusEscrowPaise     int64  `json:"bonusEscrowPaise"`
	AuctioneerPaise      int64  `json:"auctioneerPaise"`
	HMSNetPaise          int64  `json:"hmsNetPaise"`
	CoopNetPaise         int64  `json:"coopNetPaise"`
	HarbourOSRevenue     int64  `json:"harbourosRevenuePaise"`
	GSTPaise             int64  `json:"gstPaise"`
	MatchedBidID          string `json:"matchedBidId,omitempty"`
	HammerOverrideReason  string `json:"hammerOverrideReason,omitempty"`
	FloorWarningTriggered bool   `json:"floorWarningTriggered"`
	RemainingBoxes        int    `json:"remainingBoxes"`
	ServerLatencyMs       int    `json:"serverLatencyMs"`
	IdempotentReplay      bool   `json:"idempotentReplay"`
}

// AllocateLot executes the statutory hammer allocation with full fencing, idempotency,
// winning-bid verification (or audited override), Act 16 settlement math, and atomic SHA-256 ledger posting.
func (s *Service) AllocateLot(ctx context.Context, claims auth.SessionClaims, lotID string, in AllocateLotInput) (AllocationResult, error) {
	if strings.TrimSpace(in.BuyerID) == "" || in.BoxesAllocated <= 0 || in.PricePerKgPaise <= 0 || strings.TrimSpace(in.IdempotencyKey) == "" {
		return AllocationResult{}, common.ErrBadRequest("INVALID_INPUT", "buyerId, positive boxesAllocated, positive pricePerKgPaise, and idempotencyKey are required")
	}
	if in.FencingToken <= 0 {
		return AllocationResult{}, common.ErrBadRequest("FENCING_TOKEN_REQUIRED", "A positive fencingToken matching the active session lease is required")
	}
	reqHash := common.SHA256Hex(fmt.Sprintf("%s|%s|%d|%d|%s", lotID, in.BuyerID, in.BoxesAllocated, in.PricePerKgPaise, in.SessionID))
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	start := time.Now()
	var out AllocationResult
	var floorID string

	err := db.RetryTx(ctx, db.DefaultRetryMaxAttempts, func() error {
		return s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}

		// 1. Idempotency check (strict non-null request_hash comparison)
		loadExisting := func() (AllocationResult, string, error) {
			var existing AllocationResult
			var storedHash string
			qErr := tx.QueryRow(ctx, `
				SELECT a.allocation_id, a.lot_id, a.journal_id, a.buyer_id, a.boxes_allocated, a.grams_allocated,
				       a.price_per_kg_paise, a.hammer_paise, a.buyer_payable_paise, a.fisherman_net_paise,
				       a.bonus_escrow_paise, a.auctioneer_paise, a.hms_net_paise, a.coop_net_paise,
				       a.harbouros_revenue_paise, a.gst_paise, COALESCE(a.matched_bid_id,''), COALESCE(a.hammer_override_reason,''),
				       a.floor_warning_triggered, COALESCE(l.available_boxes, 0), a.server_latency_ms, a.request_hash
				FROM auction.sale_allocations a
				LEFT JOIN auction.lots l ON l.lot_id = a.lot_id AND l.tenant_id = a.tenant_id
				WHERE a.tenant_id = $1 AND a.idempotency_key = $2
			`, claims.TenantID, in.IdempotencyKey).Scan(
				&existing.AllocationID, &existing.LotID, &existing.JournalID, &existing.BuyerID,
				&existing.BoxesAllocated, &existing.GramsAllocated, &existing.PricePerKgPaise,
				&existing.HammerPaise, &existing.BuyerPayablePaise, &existing.FishermanNetPaise,
				&existing.BonusEscrowPaise, &existing.AuctioneerPaise, &existing.HMSNetPaise,
				&existing.CoopNetPaise, &existing.HarbourOSRevenue, &existing.GSTPaise,
				&existing.MatchedBidID, &existing.HammerOverrideReason,
				&existing.FloorWarningTriggered, &existing.RemainingBoxes, &existing.ServerLatencyMs, &storedHash,
			)
			return existing, storedHash, qErr
		}
		if existing, storedHash, qErr := loadExisting(); qErr == nil {
			if storedHash != reqHash {
				return common.ErrConflict("IDEMPOTENCY_KEY_REUSE_MISMATCH", "Idempotency key already used with different payload")
			}
			existing.IdempotentReplay = true
			out = existing
			return nil
		} else if !errors.Is(qErr, pgx.ErrNoRows) {
			return qErr
		}

		// 2. Load & lock lot
		var lotStatus, vesselID, fishermanID, speciesID string
		var inspGrade, lotFloorID *string
		var totalBoxes, availBoxes int
		var netGrams, availGrams int64
		if err := tx.QueryRow(ctx, `
			SELECT status, inspection_grade, vessel_id, fisherman_id, species_id,
			       total_boxes, available_boxes, net_grams, available_grams, floor_id
			FROM auction.lots WHERE lot_id = $1 AND tenant_id = $2 FOR UPDATE
		`, lotID, claims.TenantID).Scan(
			&lotStatus, &inspGrade, &vesselID, &fishermanID, &speciesID,
			&totalBoxes, &availBoxes, &netGrams, &availGrams, &lotFloorID,
		); err != nil {
			return common.ErrNotFound("LOT_NOT_FOUND", "Lot not found")
		}
		if inspGrade == nil || (lotStatus != "OPEN_FOR_AUCTION" && lotStatus != "PARTIALLY_SOLD") {
			return common.ErrConflict("LOT_NOT_OPEN", "Lot is not inspected and open for sale")
		}
		if in.BoxesAllocated > availBoxes {
			return common.ErrUnprocessable("INSUFFICIENT_BOXES", "Allocated boxes exceed available boxes")
		}

		floorID = strings.TrimSpace(in.FloorID)
		if floorID == "" && lotFloorID != nil {
			floorID = *lotFloorID
		}

		// 3. Load session & verify fencing token AND lease expiry
		var sessID, sessMode, sessStatus, sessExpiryStr string
		var sessFencing int
		var sessFloor *string
		if strings.TrimSpace(in.SessionID) != "" {
			err = tx.QueryRow(ctx, `
				SELECT session_id, auction_mode, status, fencing_token, COALESCE(lease_expires_at, ''), floor_id
				FROM auction.sessions WHERE session_id = $1 AND tenant_id = $2 FOR UPDATE
			`, in.SessionID, claims.TenantID).Scan(&sessID, &sessMode, &sessStatus, &sessFencing, &sessExpiryStr, &sessFloor)
		} else if floorID != "" {
			err = tx.QueryRow(ctx, `
				SELECT session_id, auction_mode, status, fencing_token, COALESCE(lease_expires_at, ''), floor_id
				FROM auction.sessions WHERE floor_id = $1 AND tenant_id = $2 AND status = 'OPEN' ORDER BY fencing_token DESC LIMIT 1 FOR UPDATE
			`, floorID, claims.TenantID).Scan(&sessID, &sessMode, &sessStatus, &sessFencing, &sessExpiryStr, &sessFloor)
		} else {
			err = tx.QueryRow(ctx, `
				SELECT session_id, auction_mode, status, fencing_token, COALESCE(lease_expires_at, ''), floor_id
				FROM auction.sessions WHERE tenant_id = $1 AND status = 'OPEN' ORDER BY fencing_token DESC LIMIT 1 FOR UPDATE
			`, claims.TenantID).Scan(&sessID, &sessMode, &sessStatus, &sessFencing, &sessExpiryStr, &sessFloor)
		}
		if err != nil {
			return common.ErrConflict("SESSION_NOT_OPEN", "No open auction session found")
		}
		if sessStatus != "OPEN" {
			return common.ErrConflict("SESSION_NOT_OPEN", "Auction session is not OPEN")
		}
		if in.FencingToken < sessFencing {
			return common.ErrConflict("STALE_FENCING_TOKEN", "Stale leader fencing token")
		}
		if strings.TrimSpace(sessExpiryStr) == "" {
			return common.ErrConflict("LEASE_EXPIRED", "Auction session lease has no valid expiry")
		}
		expTS, pErr := time.Parse(time.RFC3339Nano, sessExpiryStr)
		if pErr != nil || now.After(expTS) {
			return common.ErrConflict("LEASE_EXPIRED", "Auction session lease has expired; re-acquire lease before allocating")
		}
		if floorID == "" && sessFloor != nil {
			floorID = *sessFloor
		}
		fencingToRecord := in.FencingToken

		// 4. Verify Act 16 §5 auctioneer licence valid on tenant business date
		bDate := tr.BusinessDate(now)
		var licID, licStatus, licFrom, licUntil, auctioneerPayAcc string
		if strings.TrimSpace(in.AuctioneerLicenceID) != "" {
			err = tx.QueryRow(ctx, `
				SELECT licence_id, status, valid_from, valid_until, payable_account_id
				FROM harbour.auctioneer_licences WHERE licence_id = $1 AND tenant_id = $2
			`, in.AuctioneerLicenceID, claims.TenantID).Scan(&licID, &licStatus, &licFrom, &licUntil, &auctioneerPayAcc)
		} else {
			err = tx.QueryRow(ctx, `
				SELECT licence_id, status, valid_from, valid_until, payable_account_id
				FROM harbour.auctioneer_licences WHERE tenant_id = $1 AND status = 'ACTIVE' AND is_active = true
				ORDER BY valid_until DESC LIMIT 1
			`, claims.TenantID).Scan(&licID, &licStatus, &licFrom, &licUntil, &auctioneerPayAcc)
		}
		if err != nil {
			return common.ErrForbidden("LICENCE_REQUIRED", "Valid active auctioneer licence is required")
		}
		if licStatus != "ACTIVE" || bDate < licFrom || bDate > licUntil {
			return common.ErrForbidden("LICENCE_EXPIRED_ACT16_S5", "Auctioneer licence is not valid on current business day "+bDate)
		}

		// 5. Hammer vs winning bid check in HYBRID_REMOTE / DUTCH_CLOCK modes
		var matchedBidID, overrideReason string
		if sessMode == "HYBRID_REMOTE" || sessMode == "DUTCH_CLOCK" {
			var topBidID, topBuyerID string
			var topPrice, topHold int64
			bidErr := tx.QueryRow(ctx, `
				SELECT bid_id, buyer_id, price_per_kg_paise, hold_paise
				FROM auction.live_floor_bids
				WHERE tenant_id = $1 AND lot_id = $2 AND status IN ('WON','ACTIVE')
				ORDER BY CASE WHEN status = 'WON' THEN 0 ELSE 1 END, price_per_kg_paise DESC, created_at ASC
				LIMIT 1 FOR UPDATE
			`, claims.TenantID, lotID).Scan(&topBidID, &topBuyerID, &topPrice, &topHold)
			if bidErr == nil {
				if topBuyerID == in.BuyerID && topPrice == in.PricePerKgPaise {
					matchedBidID = topBidID
				} else {
					if len(strings.TrimSpace(in.HammerOverrideReason)) < 5 {
						return common.ErrConflict("HAMMER_BID_MISMATCH", fmt.Sprintf("Hammer (%s @ %d) does not match winning bid (%s @ %d); provide hammerOverrideReason (>=5 chars) to audit override", in.BuyerID, in.PricePerKgPaise, topBuyerID, topPrice))
					}
					overrideReason = strings.TrimSpace(in.HammerOverrideReason)
					matchedBidID = topBidID
				}
				// Mark bid settled & release hold (fail closed on DB error)
				if _, err := tx.Exec(ctx, `UPDATE auction.live_floor_bids SET status = 'WON', resolved_at = $1 WHERE bid_id = $2`, nowISO, topBidID); err != nil {
					return fmt.Errorf("mark winning bid settled: %w", err)
				}
				if _, err := tx.Exec(ctx, `UPDATE harbour.buyers SET active_holds_paise = GREATEST(0, active_holds_paise - $1) WHERE buyer_id = $2 AND tenant_id = $3`, topHold, topBuyerID, claims.TenantID); err != nil {
					return fmt.Errorf("release buyer active hold: %w", err)
				}
			}
		}

		// 6 & 7. Single combined lookup for species floor price (§19), active commission policy, and fisherman accounts
		var floorPrice int64
		var pol money.CommissionPolicy
		var polID, commMode, fishPayAcc, fishBonAcc string
		var signRef, signDate *string
		if err := tx.QueryRow(ctx, `
			SELECT sp.floor_price_paise_per_kg,
			       p.policy_id, p.commercial_mode, p.commission_bps, p.auctioneer_share_bps,
			       p.hms_share_bps, p.fisher_bonus_share_bps, p.coop_share_bps,
			       p.institutional_tech_share_bps, p.buyer_fee_bps, p.gst_rate_bps,
			       p.legal_signoff_ref, p.legal_signoff_date,
			       f.payable_account_id, f.bonus_escrow_account_id
			FROM harbour.species sp
			JOIN core.commission_policies p ON p.tenant_id = sp.tenant_id AND p.policy_id = $3
			JOIN harbour.fishermen f ON f.tenant_id = sp.tenant_id AND f.fisherman_id = $4
			WHERE sp.tenant_id = $1 AND sp.species_id = $2
		`, claims.TenantID, speciesID, tr.ActivePolicyID, fishermanID).Scan(
			&floorPrice,
			&polID, &commMode, &pol.CommissionBps, &pol.AuctioneerShareBps,
			&pol.HMSShareBps, &pol.FisherBonusShareBps, &pol.CoopShareBps,
			&pol.InstitutionalTechShareBps, &pol.BuyerFeeBps, &pol.GSTRateBps,
			&signRef, &signDate,
			&fishPayAcc, &fishBonAcc,
		); err != nil {
			return err
		}
		floorWarn := false
		if floorPrice > 0 && in.PricePerKgPaise < floorPrice {
			if tr.FloorEnforcement == "BLOCK" {
				return common.ErrUnprocessable("BELOW_FLOOR_PRICE", "Hammer price below statutory floor price")
			}
			if tr.FloorEnforcement == "WARN" {
				floorWarn = true
			}
		}
		pol.CommercialMode = money.CommercialMode(commMode)
		if signRef != nil {
			pol.LegalSignoffRef = *signRef
		}
		if signDate != nil {
			pol.LegalSignoffDate = *signDate
		}

		var gramsAlloc int64
		if in.BoxesAllocated == availBoxes {
			gramsAlloc = availGrams
		} else {
			gramsAlloc = (netGrams * int64(in.BoxesAllocated)) / int64(totalBoxes)
		}
		hammerPaise := computeHammerPaise(gramsAlloc, in.PricePerKgPaise)
		if hammerPaise <= 0 {
			return common.ErrUnprocessable("INVALID_HAMMER", "Computed hammer value must be > 0")
		}
		split, err := money.ComputeSaleSettlement(hammerPaise, pol, money.AuctionMode(sessMode))
		if err != nil {
			return common.ErrUnprocessable("SETTLEMENT_MATH_ERROR", err.Error())
		}

		// 8. Lock buyer & verify buyer liquidity
		var buyerRecAcc string
		var escrow, credit, unsettled, holds int64
		if err := tx.QueryRow(ctx, `
			SELECT receivable_account_id, escrow_balance_paise, approved_credit_paise, unsettled_payables_paise, active_holds_paise
			FROM harbour.buyers WHERE buyer_id = $1 AND tenant_id = $2 AND is_active = true FOR UPDATE
		`, in.BuyerID, claims.TenantID).Scan(&buyerRecAcc, &escrow, &credit, &unsettled, &holds); err != nil {
			return common.ErrNotFound("BUYER_NOT_FOUND", "Active buyer not found")
		}
		if escrow+credit-unsettled-holds < split.BuyerPayablePaise {
			return common.ErrUnprocessable("INSUFFICIENT_BUYER_LIQUIDITY", "Buyer liquidity cannot cover allocation payable")
		}

		// 9. Post balanced double-entry SHA-256 ledger journal (5-query batched UNNEST path)
		allocID := common.NewID("alc")
		legs := []ledger.Leg{
			{AccountID: buyerRecAcc, Direction: "D", AmountPaise: split.BuyerPayablePaise},
		}
		addCredit := func(acc string, amt int64) {
			if amt > 0 {
				legs = append(legs, ledger.Leg{AccountID: acc, Direction: "C", AmountPaise: amt})
			}
		}
		addCredit(fishPayAcc, split.FishermanNetPaise)
		addCredit(fishBonAcc, split.BonusEscrowPaise)
		addCredit(auctioneerPayAcc, split.AuctioneerNetPaise)
		addCredit(tr.HMSAccountID, split.HMSNetPaise)
		addCredit(tr.CoopPoolAccountID, split.CoopNetPaise)
		addCredit(tr.HarbourOSRevenueAccount, split.HarbourOSRevenuePaise)
		addCredit(tr.GSTPayableAccountID, split.GSTOnBuyerFeePaise)

		// Run ledger posting + allocation INSERT inside a savepoint so a concurrent duplicate
		// idempotency_key rolls back the journal cleanly and replays via ON CONFLICT DO NOTHING.
		sp, err := tx.Begin(ctx)
		if err != nil {
			return err
		}
		journalID, err := ledger.PostBalancedJournalInTx(ctx, sp, ledger.PostJournalInput{
			TenantID:      claims.TenantID,
			ReferenceType: "SALE_ALLOCATION",
			ReferenceID:   allocID,
			Description:   fmt.Sprintf("Sale allocation %s on lot %s", allocID, lotID),
			Legs:          legs,
			Now:           now,
		})
		if err != nil {
			_ = sp.Rollback(ctx)
			return err
		}

		// 10. Persist allocation row (computing allocation_seq inline) & update lot + buyer
		var matchedPtr, overridePtr *string
		if matchedBidID != "" {
			matchedPtr = &matchedBidID
		}
		if overrideReason != "" {
			overridePtr = &overrideReason
		}

		latencyMs := int(time.Since(start).Milliseconds())
		tag, err := sp.Exec(ctx, `
			INSERT INTO auction.sale_allocations (
				allocation_id, tenant_id, lot_id, allocation_seq, session_id, auction_mode,
				policy_id, auctioneer_licence_id, buyer_id, boxes_allocated, grams_allocated,
				price_per_kg_paise, hammer_paise, buyer_payable_paise, fisherman_net_paise,
				bonus_escrow_paise, auctioneer_paise, hms_net_paise, coop_net_paise,
				harbouros_revenue_paise, gst_paise, floor_warning_triggered, idempotency_key,
				fencing_token, journal_id, server_latency_ms, created_at, request_hash,
				matched_bid_id, hammer_override_reason
			) VALUES (
				$1,$2,$3,
				(SELECT COALESCE(MAX(allocation_seq), 0) + 1 FROM auction.sale_allocations WHERE tenant_id = $2 AND lot_id = $3),
				$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29
			)
			ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
		`, allocID, claims.TenantID, lotID, sessID, sessMode, polID, licID, in.BuyerID,
			in.BoxesAllocated, gramsAlloc, in.PricePerKgPaise, split.HammerPaise, split.BuyerPayablePaise,
			split.FishermanNetPaise, split.BonusEscrowPaise, split.AuctioneerNetPaise, split.HMSNetPaise,
			split.CoopNetPaise, split.HarbourOSRevenuePaise, split.GSTOnBuyerFeePaise, floorWarn, in.IdempotencyKey,
			fencingToRecord, journalID, latencyMs, nowISO, reqHash, matchedPtr, overridePtr)
		if err != nil {
			_ = sp.Rollback(ctx)
			return err
		}
		if tag.RowsAffected() == 0 {
			// Concurrent writer won the idempotency slot; roll back our ledger journal and replay cleanly.
			_ = sp.Rollback(ctx)
			existing, storedHash, qErr := loadExisting()
			if qErr != nil {
				return qErr
			}
			if storedHash != reqHash {
				return common.ErrConflict("IDEMPOTENCY_KEY_REUSE_MISMATCH", "Idempotency key already used with different payload")
			}
			existing.IdempotentReplay = true
			out = existing
			return nil
		}
		if err := sp.Commit(ctx); err != nil {
			return err
		}

		nextBoxes := availBoxes - in.BoxesAllocated
		nextGrams := availGrams - gramsAlloc
		nextStatus := "PARTIALLY_SOLD"
		if nextBoxes == 0 {
			nextStatus = "FULLY_SOLD"
		}
		if _, err := tx.Exec(ctx, `
			UPDATE auction.lots SET available_boxes = $1, available_grams = $2, status = $3
			WHERE lot_id = $4 AND tenant_id = $5
		`, nextBoxes, nextGrams, nextStatus, lotID, claims.TenantID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE harbour.buyers SET unsettled_payables_paise = unsettled_payables_paise + $1
			WHERE buyer_id = $2 AND tenant_id = $3
		`, split.BuyerPayablePaise, in.BuyerID, claims.TenantID); err != nil {
			return err
		}

		if overrideReason != "" {
			if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "HAMMER_BID_OVERRIDE", "ALLOCATION", allocID, map[string]any{
				"lotId": lotID, "matchedBidId": matchedBidID, "reason": overrideReason, "pricePerKgPaise": in.PricePerKgPaise,
			}, now); err != nil {
				return err
			}
		}
		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "SALE_ALLOCATED", "ALLOCATION", allocID, map[string]any{
			"lotId": lotID, "journalId": journalID, "hammerPaise": split.HammerPaise,
		}, now); err != nil {
			return err
		}

		out = AllocationResult{
			AllocationID: allocID, LotID: lotID, JournalID: journalID, BuyerID: in.BuyerID,
			BoxesAllocated: in.BoxesAllocated, GramsAllocated: gramsAlloc, PricePerKgPaise: in.PricePerKgPaise,
			HammerPaise: split.HammerPaise, BuyerPayablePaise: split.BuyerPayablePaise,
			FishermanNetPaise: split.FishermanNetPaise, BonusEscrowPaise: split.BonusEscrowPaise,
			AuctioneerPaise: split.AuctioneerNetPaise, HMSNetPaise: split.HMSNetPaise,
			CoopNetPaise: split.CoopNetPaise, HarbourOSRevenue: split.HarbourOSRevenuePaise,
			GSTPaise: split.GSTOnBuyerFeePaise, MatchedBidID: matchedBidID, HammerOverrideReason: overrideReason,
			FloorWarningTriggered: floorWarn, RemainingBoxes: nextBoxes, ServerLatencyMs: latencyMs,
		}
		return nil
		})
	})
	if err == nil && !out.IdempotentReplay {
		s.publish(claims.TenantID, floorID, "SALE_ALLOCATED", map[string]any{
			"allocationId": out.AllocationID, "lotId": lotID, "floorId": floorID,
			"hammerPaise": out.HammerPaise, "serverNowUtcIso": nowISO,
		})
	}
	return out, err
}

type SessionCloseSummary struct {
	SessionID      string   `json:"sessionId"`
	FloorID        string   `json:"floorId,omitempty"`
	Resolution     string   `json:"resolution"`
	UnsoldLotCount int      `json:"unsoldLotCount"`
	UnsoldBoxCount int      `json:"unsoldBoxCount"`
	UnsoldGrams    int64    `json:"unsoldGrams"`
	UnsoldLotIDs   []string `json:"unsoldLotIds"`
	ClosedAt       string   `json:"closedAt"`
}

// CloseSession closes an open auction session, marks remaining open/partially-sold lots as UNSOLD
// according to tenant policy (CARRY_OVER / RETURN_TO_FISHER), and returns the unsold box summary.
func (s *Service) CloseSession(ctx context.Context, claims auth.SessionClaims, sessionID string) (SessionCloseSummary, error) {
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var out SessionCloseSummary

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}

		var flrID *string
		var status string
		if err := tx.QueryRow(ctx, `SELECT floor_id, status FROM auction.sessions WHERE session_id = $1 AND tenant_id = $2 FOR UPDATE`, sessionID, claims.TenantID).Scan(&flrID, &status); err != nil {
			return common.ErrNotFound("SESSION_NOT_FOUND", "Auction session not found")
		}
		if status != "OPEN" {
			return common.ErrConflict("SESSION_ALREADY_CLOSED", "Auction session is already closed")
		}
		if _, err := tx.Exec(ctx, `UPDATE auction.sessions SET status = 'CLOSED', active_lot_id = NULL WHERE session_id = $1 AND tenant_id = $2`, sessionID, claims.TenantID); err != nil {
			return err
		}
		if flrID != nil && *flrID != "" {
			if _, err := tx.Exec(ctx, `UPDATE auction.floors SET active_lot_id = NULL, dutch_started_at = NULL, updated_at = $1 WHERE floor_id = $2 AND tenant_id = $3`, nowISO, *flrID, claims.TenantID); err != nil {
				return fmt.Errorf("clear floor active lot: %w", err)
			}
		}

		// Mark remaining open/partially-sold lots on this floor as UNSOLD
		var rows pgx.Rows
		if flrID != nil && *flrID != "" {
			rows, err = tx.Query(ctx, `
				UPDATE auction.lots
				SET status = 'UNSOLD', unsold_resolution = $1, unsold_at = $2
				WHERE tenant_id = $3 AND (floor_id = $4 OR floor_id IS NULL)
				  AND status IN ('OPEN_FOR_AUCTION','PARTIALLY_SOLD')
				RETURNING lot_id, available_boxes, available_grams
			`, tr.UnsoldLotPolicy, nowISO, claims.TenantID, *flrID)
		} else {
			rows, err = tx.Query(ctx, `
				UPDATE auction.lots
				SET status = 'UNSOLD', unsold_resolution = $1, unsold_at = $2
				WHERE tenant_id = $3 AND status IN ('OPEN_FOR_AUCTION','PARTIALLY_SOLD')
				RETURNING lot_id, available_boxes, available_grams
			`, tr.UnsoldLotPolicy, nowISO, claims.TenantID)
		}
		if err != nil {
			return err
		}
		defer rows.Close()

		ids := []string{}
		totalBoxes := 0
		var totalGrams int64
		for rows.Next() {
			var id string
			var b int
			var g int64
			if err := rows.Scan(&id, &b, &g); err != nil {
				return err
			}
			ids = append(ids, id)
			totalBoxes += b
			totalGrams += g
		}
		if err := rows.Err(); err != nil {
			return err
		}

		if err := common.WriteAudit(ctx, tx, claims.TenantID, claims.Sub, claims.Role, "AUCTION_SESSION_CLOSED", "SESSION", sessionID, map[string]any{
			"resolution": tr.UnsoldLotPolicy, "unsoldLotCount": len(ids), "unsoldBoxCount": totalBoxes,
		}, now); err != nil {
			return err
		}
		out = SessionCloseSummary{
			SessionID: sessionID, Resolution: tr.UnsoldLotPolicy, UnsoldLotCount: len(ids),
			UnsoldBoxCount: totalBoxes, UnsoldGrams: totalGrams, UnsoldLotIDs: ids, ClosedAt: nowISO,
		}
		if flrID != nil {
			out.FloorID = *flrID
		}
		return nil
	})
	return out, err
}

// computeHammerPaise computes round(grams * pricePerKgPaise / 1000) using exact big.Int half-up rounding.
func computeHammerPaise(grams, pricePerKgPaise int64) int64 {
	num := new(big.Int).Mul(big.NewInt(grams), big.NewInt(pricePerKgPaise))
	num.Add(num, big.NewInt(500))
	num.Div(num, big.NewInt(1000))
	return num.Int64()
}
