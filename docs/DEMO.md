# HarbourOS 2-Minute Evaluation Demo (`docs/DEMO.md`)

A reproducible walkthrough using **100% synthetic data** created by `harbourctl demo-seed`.

> **Screenshots:** `UNVERIFIED` — Playwright is not available in this sandbox. Run the Playwright capture suite in CI or locally after booting the seeded app to attach screenshots.

---

## 1. Safety Guards Built into `harbourctl demo-seed`

Source: `backend/cmd/harbourctl/demoseed.go`

- **Refuses** `APP_ENV=production` or `APP_ENV=staging` (only `development`, `test`, or `demo` are permitted).
- **Refuses** any database that already contains rows in `core.tenants` (cannot pollute real harbour data).
- Uses exclusively synthetic records: phone prefix `+919900000xxx`, vessel prefix `IND-KL-99-DM-xxxx`, synthetic GSTIN `32AAACD0001D1Z5`.

## 2. Boot & Seed (30 seconds)

```bash
export APP_ENV=development
export DEMO_MODE=true
export DATABASE_URL="postgres://harbour_app:<pass>@localhost:5432/harbouros"
export DATABASE_PLATFORM_URL="postgres://harbour_platform:<pass>@localhost:5432/harbouros"
export JWT_SECRET="<32+ random bytes>"
export QR_SIGNING_SECRET="<32+ random bytes>"
export APP_ENCRYPTION_KEY="<32-byte base64 key>"

# 1. Migrate with harbour_owner role
DATABASE_PLATFORM_URL="postgres://harbour_owner:<pass>@localhost:5432/harbouros" \
  go run ./backend/cmd/harbourctl migrate

# 2. Seed one complete synthetic harbour
go run ./backend/cmd/harbourctl demo-seed
```

What `demo-seed` creates (all through real Go domain services & double-entry ledger):
- **Tenant:** `Demo Munambam Fishing Harbour (Synthetic Data)` (`MDEMO`)
- **3 Buyers:** paddles `101`, `102`, `103` with escrow & credit limits
- **20 Fishermen & 20 Vessels:** `Demo Fisher 01..20`, `IND-KL-99-DM-0001..0020` (4 vessels flagged with active co-op loan for Act 16 s.4(8) testing)
- **5 Species:** `SEER`, `POM`, `PRN`, `MAC`, `SRD` with published floor prices in paise/kg
- **Staff Accounts:**
  - `SUPER_ADMIN`: `+919900000001`
  - `HARBOUR_ADMIN`: `+919900000010`
  - `LICENSED_AUCTIONEER`: `+919900000011` (active 1-year licence `DEMO-LIC-2026-01`)
  - `WEIGHING_OPERATOR`: `+919900000012`
  - `AUTHORIZED_INSPECTOR`: `+919900000013`
  - `ACCOUNTANT`: `+919900000014`
- **Sample Day Lots (all states):** `2 WEIGHED_PENDING_INSPECTION`, `2 OPEN_FOR_AUCTION`, `1 BLOCKED_UNFIT`, `1 WITHDRAWN`, `1 VOIDED`, `1 PARTIALLY_SOLD`, `3 SOLD` (4 live ledger allocations with SHA-256 hash chain).

## 3. 2-Minute Scripted Walkthrough

1. **0:00 — Dockside Weighing (`+919900000012`):** Open Weighing & Lots. Show the 2 lots in `WEIGHED_PENDING_INSPECTION` and the signed QR tag preview.
2. **0:25 — Quality Inspection (`+919900000013`):** Open Inspection (s.21). Point out the `BLOCKED_UNFIT` sardine lot (`12.8°C`) and certify one pending lot as `A_EXPORT`.
3. **0:50 — Auction Pit (`+919900000011`):** Open Auction Pit Pad. Show the `PARTIALLY_SOLD` King Seer lot (4/10 boxes allocated) and floor-price indicator (`WARN` mode).
4. **1:15 — Harbour Accounting & Ledger (`+919900000014`):** Open Harbour Admin → Accounting. Click **Verify SHA-256 Ledger** (`GET /api/v1/ledger/verify`) and show zero-sum balanced double-entry journals.
5. **1:35 — Statutory Export (`+919900000010`):** Open Harbour Admin → Reports. Download `GET /api/v1/reports/statutory-apportionment?format=csv` (see Section 4 below).
6. **1:50 — Operator Access Gate (`+919900000001`):** Log in as `SUPER_ADMIN`, show that harbour records are hidden (`operatorAccessRequired: true`) until the `HARBOUR_ADMIN` approves a time-boxed `DATA_READ` grant with step-up OTP.

---

## 4. Sample Section 22 Statutory Export (Generated from Demo Math)

Endpoint in Go backend: `GET /api/v1/reports/statutory-apportionment?format=csv` (and alias `daily-auction`), implemented in `backend/internal/httpserver/frontend_helpers.go` (`buildStatutoryReport`).

Illustrative sample output for the 4 demo allocations produced by `harbourctl demo-seed` (exact integer paise under Mode A `FIXED_SAAS_ONLY`, 5% statutory commission split `20/20/40/20`, 0% dockside GST):

```csv
lotCode,speciesCode,buyerName,boxesAllocated,gramsAllocated,hammerPaise,fishermanNetPaise,bonusEscrowPaise,auctioneerPaise,hmsNetPaise,coopNetPaise,gstPaise,createdAt
LOT-MDEMO-20261220-0008,SEER,Demo Malabar Seafood Exports,4,100000,7200000,6840000,144000,72000,72000,72000,0,2026-12-20T06:15:00Z
LOT-MDEMO-20261220-0009,SEER,Demo Malabar Seafood Exports,5,125000,8750000,8312500,175000,87500,87500,87500,0,2026-12-20T06:20:00Z
LOT-MDEMO-20261220-0010,POM,Demo Cochin Cold Chain Traders,5,125000,7875000,7481250,157500,78750,78750,78750,0,2026-12-20T06:25:00Z
LOT-MDEMO-20261220-0011,PRN,Demo Ernakulam Wholesale Mart,5,125000,6625000,6293750,132500,66250,66250,66250,0,2026-12-20T06:30:00Z
```

*(Note: Row 1 math check: `100 kg × ₹720/kg = ₹72,000 = 7,200,000 paise`. Fisherman 95% = `6,840,000`. Commission 5% = `360,000` split: Bonus 40% `144,000` + Auctioneer 20% `72,000` + HMS 20% `72,000` + Co-op 20% `72,000` = `360,000`. Total = `7,200,000` exact.)*

> **Notice:** `GET /api/v1/reports/statutory-apportionment` is derived from `auction.sale_allocations`; running `harbourctl demo-seed` against PostgreSQL 16 and downloading the live CSV is `UNVERIFIED` in this sandbox.

---

## 5. One-Page Field-to-Statute Mapping (Section 22 Return)

| Export Field | Meaning & Units | Statutory Mapping | Confirmation Status |
| :--- | :--- | :--- | :--- |
| `lotCode` | Unique daily harbour lot identifier (`LOT-<SHORT>-<YYYYMMDD>-<SEQ>`) | Auction register traceability under Act 16 of 2021 s.22 | `NEEDS COUNSEL CONFIRMATION` (exact Annexure column name) |
| `speciesCode` | Standardized species code (`harbour.species.code`) | Species-wise catch & floor-price reporting (s.19(1) & s.22) | `NEEDS COUNSEL CONFIRMATION` |
| `buyerName` | Registered wholesale buyer name | Purchaser identity in auction return (s.22) | `NEEDS COUNSEL CONFIRMATION` |
| `boxesAllocated` | Count of crates/boxes sold in this allocation | Sale quantity record (s.22) | `NEEDS COUNSEL CONFIRMATION` |
| `gramsAllocated` | Integer net mass in grams (`1000 g = 1 kg`) | Exact weight sold without rounding drift (s.22) | `NEEDS COUNSEL CONFIRMATION` |
| `hammerPaise` | Gross auction hammer value in integer INR paise (`100 paise = ₹1`) | Gross sale proceeds before statutory commission (s.10(1) / s.22) | `NEEDS COUNSEL CONFIRMATION` |
| `fishermanNetPaise` | Net payable credited to vessel owner / fisherman (95% default; 100% in co-op procurement) | Net fisherman proceeds, zero illegal deductions (s.23) | `NEEDS COUNSEL CONFIRMATION` |
| `bonusEscrowPaise` | Fishermen Annual Production Bonus escrow share (40% of 5% = 2.00% GTV in harbours; 30% in markets) | Act 16 of 2021 s.10(1) / s.14(1) *(check s.4(4)/s.4(5) numbering)* | `NEEDS COUNSEL CONFIRMATION` |
| `auctioneerPaise` | Licensed auctioneer fee share (20% of 5% = 1.00% GTV; 0% in HMS direct takeover) | Act 16 of 2021 s.10(1) / s.10(1) Proviso | `NEEDS COUNSEL CONFIRMATION` |
| `hmsNetPaise` | Harbour/Market Management Society share (20% of 5% = 1.00% GTV) | Act 16 of 2021 s.10(1) / s.14(1) | `NEEDS COUNSEL CONFIRMATION` |
| `coopNetPaise` | Fisheries Co-operative Society share (20% of 5% harbour; 30% market) | Act 16 of 2021 s.10(1) / s.14(1) | `NEEDS COUNSEL CONFIRMATION` |
| `gstPaise` | GST amount in integer paise (`0` on dockside Modes A/B; buyer fee GST only in Mode C) | GST treatment pending tax counsel (`OPEN-03`) | `NEEDS COUNSEL CONFIRMATION` |
| `createdAt` | UTC ISO-8601 timestamp of allocation commit | Statutory filing chronology (s.22) | `NEEDS COUNSEL CONFIRMATION` |

*See `docs/LEGAL_REVIEW.md` for full statutory references and open counsel items (`OPEN-01`–`OPEN-20`).*
