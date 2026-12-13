package ledgerhash

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/harbouros/backend/internal/domain/money"
)

const GenesisPrevHash = "0000000000000000000000000000000000000000000000000000000000000000"

type Direction string

const (
	Debit  Direction = "D"
	Credit Direction = "C"
)

type EntryHashInput struct {
	TenantID          string
	EntrySeq          int64
	PrevRowHash       string
	JournalID         string
	AccountID         string
	Direction         Direction
	AmountPaise       int64
	CreatedAtUTCIsoMs string
}

// FormatCanonicalPayload matches src/shared/domain/ledger-hash.ts byte-for-byte:
// tenant_id|entry_seq|prev_row_hash|journal_id|account_id|direction|amount_paise|created_at_utc_iso_ms
func FormatCanonicalPayload(in EntryHashInput) string {
	return strings.Join([]string{
		in.TenantID,
		strconv.FormatInt(in.EntrySeq, 10),
		in.PrevRowHash,
		in.JournalID,
		in.AccountID,
		string(in.Direction),
		strconv.FormatInt(in.AmountPaise, 10),
		in.CreatedAtUTCIsoMs,
	}, "|")
}

func ComputeEntryHash(in EntryHashInput) string {
	sum := sha256.Sum256([]byte(FormatCanonicalPayload(in)))
	return hex.EncodeToString(sum[:])
}

type ChainEntry struct {
	EntryHashInput
	RowHash string
}

// VerifyChain validates sequential entry_seq, prev_row_hash continuity from genesis, and SHA-256 digests.
func VerifyChain(entries []ChainEntry) error {
	expectedPrev := GenesisPrevHash
	var expectedSeq int64 = 1
	for _, e := range entries {
		if e.EntrySeq != expectedSeq {
			return fmt.Errorf("sequence gap at seq=%d (expected %d)", e.EntrySeq, expectedSeq)
		}
		if e.PrevRowHash != expectedPrev {
			return fmt.Errorf("prev_row_hash mismatch at seq=%d", e.EntrySeq)
		}
		computed := ComputeEntryHash(e.EntryHashInput)
		if computed != e.RowHash {
			return fmt.Errorf("row_hash tamper detected at seq=%d: expected %s got %s", e.EntrySeq, computed, e.RowHash)
		}
		expectedPrev = e.RowHash
		expectedSeq++
	}
	return nil
}

type JournalEntryDraft struct {
	AccountID   string
	Direction   Direction
	AmountPaise int64
}

type SaleLedgerAccounts struct {
	BuyerAccountID                string
	FishermanPayableAccountID     string
	FishermanBonusEscrowAccountID string
	AuctioneerAccountID           string
	HMSAccountID                  string
	CoopAccountID                 string
	HarbourOSRevenueAccountID     string
	GSTPayableAccountID           string
}

// BuildSaleJournalEntries emits balanced double-entry debit/credit lines for an Act 16 sale settlement.
func BuildSaleJournalEntries(s money.SettlementBreakdown, a SaleLedgerAccounts) ([]JournalEntryDraft, error) {
	candidates := []JournalEntryDraft{
		{AccountID: a.BuyerAccountID, Direction: Debit, AmountPaise: s.BuyerPayablePaise},
		{AccountID: a.FishermanPayableAccountID, Direction: Credit, AmountPaise: s.FishermanNetPaise},
		{AccountID: a.FishermanBonusEscrowAccountID, Direction: Credit, AmountPaise: s.BonusEscrowPaise},
		{AccountID: a.AuctioneerAccountID, Direction: Credit, AmountPaise: s.AuctioneerNetPaise},
		{AccountID: a.HMSAccountID, Direction: Credit, AmountPaise: s.HMSNetPaise},
		{AccountID: a.CoopAccountID, Direction: Credit, AmountPaise: s.CoopNetPaise},
		{AccountID: a.HarbourOSRevenueAccountID, Direction: Credit, AmountPaise: s.HarbourOSRevenuePaise},
		{AccountID: a.GSTPayableAccountID, Direction: Credit, AmountPaise: s.GSTOnBuyerFeePaise},
	}

	active := make([]JournalEntryDraft, 0, len(candidates))
	var sumD, sumC int64
	for _, c := range candidates {
		if c.AmountPaise <= 0 {
			continue
		}
		if c.Direction == Debit {
			sumD += c.AmountPaise
		} else {
			sumC += c.AmountPaise
		}
		active = append(active, c)
	}
	if len(active) == 0 {
		return nil, errors.New("sale journal has zero active lines")
	}
	if sumD != sumC {
		return nil, fmt.Errorf("unbalanced sale journal: sumD=%d != sumC=%d", sumD, sumC)
	}
	return active, nil
}

// BuildReversalJournalEntries inverts D <-> C to create balanced compensating contra-entries.
func BuildReversalJournalEntries(orig []JournalEntryDraft) []JournalEntryDraft {
	out := make([]JournalEntryDraft, len(orig))
	for i, e := range orig {
		dir := Credit
		if e.Direction == Credit {
			dir = Debit
		}
		out[i] = JournalEntryDraft{
			AccountID:   e.AccountID,
			Direction:   dir,
			AmountPaise: e.AmountPaise,
		}
	}
	return out
}
