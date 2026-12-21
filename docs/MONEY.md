# HarbourOS Money & Rounding Specification (`docs/MONEY.md`)

All monetary calculations in HarbourOS use exact integer **paise** (`1 INR = 100 paise`) with arbitrary-precision `math/big` intermediates and explicit `int64` overflow checks. Floating-point arithmetic is never used for ledger posting, statutory splits, GST splits, or trip settlements.

---

## 1. Weight Valuation (`domain/money.ComputeWeightAmountPaise`)

- Formula: `floor((grams * pricePerKgPaise + 500) / 1000)` (round half up to the nearest paisa).
- Rejects negative `grams` or `pricePerKgPaise`, and any result overflowing `int64`.

## 2. Basis-Point Percentage (`domain/money.ApplyBpsRoundHalfUp`)

- Formula: `floor((amountPaise * bps + 5000) / 10000)` (round half up).
- Rejects negative inputs and `int64` overflow.

## 3. Statutory Sale Commission Split (Kerala Act 16 of 2021)

Source: `backend/internal/domain/money/money.go`

- Statutory cap: `0 <= commissionBps <= 500` (5.00% maximum under s.16(1)).
- Total commission: `totalCommission = ApplyBpsRoundHalfUp(hammerPaise, commissionBps)`.
- Fisherman net: `fishermanNet = hammerPaise - totalCommission`.
- Four-pillar distribution via **Hamilton / Largest-Remainder Method** (`AllocateLargestRemainder`), requiring `weightsBps` non-negative and summing to exactly `10,000` bps (`math/big` checked):
  1. Index `0`: Auctioneer share
  2. Index `1`: HMS / Market society share
  3. Index `2`: Fisher bonus / Welfare fund share
  4. Index `3`: Co-op / LSGI share
- **Deterministic tie-break order** when two remainders are equal: Auctioneer (`0`) → HMS (`1`) → Fisher bonus (`2`) → Co-op (`3`).
- `COOP_PROCUREMENT` (s.19(2)): `totalCommission = 0`, `fishermanNet = hammerPaise`, `buyerPayable = hammerPaise`.
- `HMS_DIRECT_TAKEOVER` (s.10 proviso): Auctioneer weight is added to HMS weight; Auctioneer receives `0`.
- Commercial modes (`INSTITUTIONAL_TECH_SHARE` and `HYBRID`, requiring `LegalSignoffRef` and `LegalSignoffDate`):
  - Tech share cut is taken independently from `hmsGross` and `coopGross` using `ApplyBpsRoundHalfUp(gross, techBps)`.
  - In `HYBRID` mode, `buyerFee = ApplyBpsRoundHalfUp(hammerPaise, buyerFeeBps)` and `gstOnBuyerFee = ApplyBpsRoundHalfUp(buyerFee, gstRateBps)`.
- **Conservation invariant (asserted on every call):**
  ```text
  fishermanNet + bonusEscrow + auctioneerGross + hmsNet + coopNet + harbourRevenue + gstOnBuyerFee == buyerPayable
  ```
  where `harbourRevenue = instShare + buyerFee` and `buyerPayable = hammerPaise + buyerFee + gstOnBuyerFee`.

### Worked Example (Harbour 5% commission, `FIXED_SAAS_ONLY`, `PHYSICAL_SHOUT`)
- Inputs: `hammerPaise = 100001` (₹1,000.01), `commissionBps = 500`, weights `[2000, 2000, 4000, 2000]`.
- `totalCommission = floor((100001 * 500 + 5000) / 10000) = floor(50005500 / 10000) = 5000` paise.
- `fishermanNet = 100001 - 5000 = 95001` paise.
- Exact shares of `5000`: Auctioneer `1000`, HMS `1000`, Fisher bonus `2000`, Co-op `1000` (sum `5000`).
- Check: `95001 + 2000 + 1000 + 1000 + 1000 + 0 + 0 = 100001 == buyerPayable`.

### Worked Example (Largest-Remainder Tie-Break)
- Inputs: `totalAmountPaise = 101`, weights `[2500, 2500, 2500, 2500]`.
- Exact floors: `[25, 25, 25, 25]`, remainders `[2500, 2500, 2500, 2500]` (sum `100`, `leftover = 1`).
- Tie-break picks index `0` (Auctioneer) → `[26, 25, 25, 25]` (sum `101`).

## 4. GST Split (`domain/gst.ComputeTaxSplit`)

Source: `backend/internal/domain/gst/gst.go`

- `totalTax = floor((taxableValuePaise * gstRateBps + 5000) / 10000)` using `math/big`, checked for `int64` overflow.
- Overflow check on `taxableValuePaise + totalTax <= math.MaxInt64`.
- **Inter-state (`supplierStateCode != placeOfSupplyStateCode`):** `igst = totalTax`, `cgst = 0`, `sgst = 0`.
- **Intra-state (`supplierStateCode == placeOfSupplyStateCode`):** `cgst = totalTax / 2`, `sgst = totalTax - cgst`, `igst = 0`. Any odd paisa remainder goes strictly to `sgst`.
- Conservation invariant: `cgst + sgst + igst == totalTax` and `taxableValuePaise + totalTax == totalInvoicePaise`.

### Worked Example (Odd Paisa Intra-State)
- `taxableValuePaise = 105`, `gstRateBps = 1800` (18%):
  - `totalTax = floor((105 * 1800 + 5000) / 10000) = floor(194000 / 10000) = 19` paise.
  - `cgst = 19 / 2 = 9` paise; `sgst = 19 - 9 = 10` paise; `igst = 0`.
  - `totalInvoicePaise = 105 + 19 = 124` paise.

## 5. Boat Trip Settlement / "Panku" (`domain/tripsettlement.Compute`)

Source: `backend/internal/domain/tripsettlement/tripsettlement.go` (mirrored in `src/web/lib/trip-settlement.ts`).

- Validates:
  - `netProceedsPaise >= 0`, all expenses `>= 0`
  - `0 <= boatSharePct <= 100`
  - `1 <= crewCount <= 60`
  - `totalExpenses = diesel + ice + harbourFees + provisions <= netProceedsPaise` (overflow-checked)
- Calculations:
  - `distributable = netProceedsPaise - totalExpenses`
  - `boatBase = floor((distributable * boatSharePct) / 100)` (`math/big`)
  - `crewPool = distributable - boatBase`
  - `perCrew = floor(crewPool / crewCount)`
  - `crewRemainder = crewPool % crewCount`
  - `boatOwnerNet = boatBase + crewRemainder` *(remainder paise credited to boat owner net for exact conservation)*
- **Conservation invariant:**
  ```text
  totalExpenses + boatOwnerNet + (perCrew * crewCount) == netProceedsPaise
  ```

### Worked Example (Non-Zero Crew Remainder)
- Inputs: `netProceeds = 10000` (₹100.00), `expenses = 0`, `boatSharePct = 40`, `crewCount = 3`.
- `boatBase = floor(10000 * 40 / 100) = 4000`.
- `crewPool = 6000` — if `boatSharePct = 39`: `boatBase = 3900`, `crewPool = 6100`.
- `perCrew = floor(6100 / 3) = 2033`, `crewRemainder = 6100 % 3 = 1`.
- `boatOwnerNet = 3900 + 1 = 3901`.
- Check: `0 + 3901 + (2033 * 3) = 3901 + 6099 = 10000 == netProceeds`.
