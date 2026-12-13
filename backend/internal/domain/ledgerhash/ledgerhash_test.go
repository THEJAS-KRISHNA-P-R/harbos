package ledgerhash

import (
	"testing"

	"github.com/harbouros/backend/internal/domain/money"
)

func TestLedgerHashGoldenParityWithTypeScript(t *testing.T) {
	in := EntryHashInput{
		TenantID:          "ten-munambam",
		EntrySeq:          1,
		PrevRowHash:       GenesisPrevHash,
		JournalID:         "JRN-001",
		AccountID:         "2010-FSH-1",
		Direction:         Credit,
		AmountPaise:       6840003,
		CreatedAtUTCIsoMs: "2026-12-12T00:15:00.123Z",
	}
	const wantTS = "82c6c8e88a973f7397b885f27351e44d798cebe9b972a145e61e1fc20cc8a792"
	got := ComputeEntryHash(in)
	if got != wantTS {
		t.Fatalf("SHA-256 ledger hash mismatch vs TypeScript!\ngot:  %s\nwant: %s", got, wantTS)
	}

	// Verify 2-entry chain & detect tamper
	in2 := EntryHashInput{
		TenantID:          "ten-munambam",
		EntrySeq:          2,
		PrevRowHash:       got,
		JournalID:         "JRN-001",
		AccountID:         "1200-BUY-1",
		Direction:         Debit,
		AmountPaise:       6840003,
		CreatedAtUTCIsoMs: "2026-12-12T00:15:00.123Z",
	}
	h2 := ComputeEntryHash(in2)
	chain := []ChainEntry{
		{EntryHashInput: in, RowHash: got},
		{EntryHashInput: in2, RowHash: h2},
	}
	if err := VerifyChain(chain); err != nil {
		t.Fatalf("expected clean chain, got %v", err)
	}

	// Tamper amount by 1 paisa -> must fail verification
	chain[0].AmountPaise++
	if err := VerifyChain(chain); err == nil {
		t.Fatalf("expected VerifyChain to detect 1-paisa tamper")
	}
}

func TestBuildSaleAndReversalEntriesBalanced(t *testing.T) {
	policy := money.CommissionPolicy{
		CommissionBps: 500, AuctioneerShareBps: 2000, HMSShareBps: 2000,
		FisherBonusShareBps: 4000, CoopShareBps: 2000, CommercialMode: money.ModeFixedSaaSOnly,
	}
	s, err := money.ComputeSaleSettlement(1000000, policy, money.AuctionPhysicalShout)
	if err != nil {
		t.Fatal(err)
	}
	entries, err := BuildSaleJournalEntries(s, SaleLedgerAccounts{
		BuyerAccountID: "ACC-BUY", FishermanPayableAccountID: "ACC-FSH",
		FishermanBonusEscrowAccountID: "ACC-BON", AuctioneerAccountID: "ACC-AUC",
		HMSAccountID: "ACC-HMS", CoopAccountID: "ACC-COOP",
		HarbourOSRevenueAccountID: "ACC-REV", GSTPayableAccountID: "ACC-GST",
	})
	if err != nil {
		t.Fatalf("BuildSaleJournalEntries failed: %v", err)
	}
	rev := BuildReversalJournalEntries(entries)
	var sumD, sumC int64
	for _, e := range rev {
		if e.Direction == Debit {
			sumD += e.AmountPaise
		} else {
			sumC += e.AmountPaise
		}
	}
	if sumD != sumC || sumD != 1000000 {
		t.Fatalf("reversal journal unbalanced: D=%d C=%d", sumD, sumC)
	}
}
