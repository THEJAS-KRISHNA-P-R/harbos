# HarbourOS

**Multi-tenant statutory fisheries auction, dockside weighing, and double-entry clearing house engineered for the Kerala Fish Auctioning, Marketing and Maintenance of Quality Act, 2021 (Act 16 of 2021).**

HarbourOS runs as a **statically linked Go 1.24 backend** (`harbouros-api`, `harbouros-worker`, `harbourctl`) shipped in a **non-root distroless container** (`gcr.io/distroless/static-debian12:nonroot`) alongside a **React 19 + Vite offline-first PWA** and **PostgreSQL 16** with strict dual-role Row-Level Security (`FORCE RLS`).

---

## Go System Architecture

```mermaid
flowchart LR
  subgraph Client["React 19 + Vite PWA (7 Role Workspaces · EN / മലയാളം)"]
    W1["Dockside Weighing\nWeb Serial / BLE Scale\nESC/POS Thermal Print"]
    W2["Auction Pit & TV Board\nMulti-Floor SSE · Dutch Clock\nLeader Lease Fencing"]
    W3["QC · Buyer · Fisher\nHarbour Admin · Platform"]
    IDB["IndexedDB Offline Queue\n& Versioned Masterdata Cache\nStaleness Banner + SW Reload"]
  end

  subgraph GoAPI["Go 1.24 API Binary (/usr/local/bin/harbouros-api · Distroless)"]
    AUTH["OTP + scrypt PIN + HS256 JWT\nLive Session Revocation · Default-Deny RBAC"]
    SVC["12 Domain Modules (pgx/v5)\nInteger-Paise BigInt Math · AES-256-GCM Bank Vault\nGST PDF/GSTR-1 · Mode A SaaS Billing"]
    SSE["Per-Floor SSE Hub\n/api/v1/events/stream (15s Heartbeat + Last-Event-ID)"]
    OBS["Prometheus /api/v1/metrics\nOpt-in Sentry Envelope v7 Reporter"]
    SPA["Static SPA File Server (/app/dist)\nStrict CSP · JSON 404 on /api/*"]
  end

  subgraph DB["PostgreSQL 16 (20 Immutable Migrations · Dual-Role Pools)"]
    APP["harbour_app (NOBYPASSRLS)\nTenant Tables · FORCE RLS · PgBouncer Tx-Mode"]
    PLAT["harbour_platform (Owner / BYPASSRLS)\nPre-Auth · Worker · Cross-Tenant Governance"]
    TRG["Append-Only Ledger Triggers\nSHA-256 Hash Chain · Fencing Guard"]
  end

  subgraph GoWorker["Go 1.24 Worker (/usr/local/bin/harbouros-worker)"]
    DSP["5s Outbox Dispatcher\nMSG91 OTP vs DLT Flow (Dead-Letter Unknown)\nPayment Intent Expiry + /metrics"]
  end

  subgraph CLI["Go Ops CLI (/usr/local/bin/harbourctl)"]
    CTL["check-config · healthcheck · migrate\napply-owner-rls · admin-bootstrap\nverify-ledger · export-data"]
  end

  W1 & W2 & W3 --> AUTH --> SVC
  IDB -.-> SVC
  SSE --> W2 & W3
  SVC --> APP --> TRG
  AUTH --> PLAT
  DSP --> PLAT
  CTL --> PLAT
```

---

## Binaries & Package Layout (`backend/`)

| Binary / Package | Purpose |
| :--- | :--- |
| `backend/cmd/harbouros-api` | Single production HTTP server serving all `/api/v1/*` routes, per-floor SSE streams, `/healthz`, `/readyz`, `/api/v1/metrics`, and the static Vite SPA (`STATIC_DIR`). |
| `backend/cmd/harbouros-worker` | Background outbox dispatcher (MSG91 OTP vs DLT Flow routing with strict unknown-template dead-lettering), expired payment intent reconciler, and Prometheus `/metrics` listener. |
| `backend/cmd/harbourctl` | Production operations CLI: `check-config`, `healthcheck` (distroless `HEALTHCHECK`), `migrate`, `apply-owner-rls`, `admin-bootstrap`, `verify-ledger`, and `export-data`. |
| `backend/internal/domain/*` | Pure, race-tested statutory math (`money`, `businessday` IST boundary logic, `ledgerhash` SHA-256 chain parity, `dutch` server-clock pricing, `gst` CGST/SGST/IGST + PDF 1.4 + GSTR-1 CSV). |
| `backend/internal/modules/*` | 12 PostgreSQL `pgx/v5` modules (`identity`, `tenancy`, `masterdata`, `lots`, `ledger`, `auction`, `payouts`, `payments`, `bonuses`, `notifications`, `billing`, `reports`). |
| `backend/internal/crypto/envelope` | AES-256-GCM envelope encryption with tenant+entity AAD for beneficiary bank account numbers at rest. |
| `backend/internal/rbac` | Default-deny route authorization matrix, anti-privilege-escalation checks, and strict `404` demo route gating when `DEMO_MODE=false`. |
| `backend/internal/testdb` | Real PostgreSQL 16 integration harness (uses `DATABASE_URL_TEST` when provided, or embedded PGlite wire bridge locally). |

---

## Statutory Clearing Formula (Kerala Act 16 of 2021)

All currency math runs in exact integer paise (`int64` / `BigInt`) with zero floating-point rounding drift (`backend/internal/domain/money/money.go`):

| Statutory Component | Act 16 Basis | Allocation | Ledger Account |
| :--- | :--- | :--- | :--- |
| **Fisherman Net Settlement** | §16(1) | **95.0%** of Gross Hammer | `2010-FSH-*` (`FISHERMAN_PAYABLE`) |
| **Fisher Annual Bonus Escrow** | §16(3)(c) | **40%** of 5% commission (**2.0%** gross) | `2300-FSH-*` (`FISHERMAN_BONUS_ESCROW`) |
| **Licensed Auctioneer Fee** | §16(3)(a) | **20%** of 5% commission (**1.0%** gross) | `2150-LIC-*` (`AUCTIONEER_PAYABLE`) |
| **Harbour Management Society** | §16(3)(b) | **20%** of 5% commission (**1.0%** gross) | `2100-HMS` (`HMS_FUND`) |
| **Primary Co-op Society Pool** | §16(3)(d) | **20%** of 5% commission (**1.0%** gross) | `2200-COOP` (`COOP_SOCIETY_FUND`) |

Additional invariants enforced in Go and PostgreSQL:
- **IST Business Day (`Asia/Kolkata`):** Per-tenant timezone (`businessday.For`) governs licence validity, trawl bans, payout batch codes, policy effective dates, ledger anchors, and `<= 92`-day reports.
- **Multi-Floor Auctions:** Multiple concurrent `auction.floors` per harbour, server-computed Dutch descending clock with atomic first-stop winner, configurable minimum increments, floor-price `WARN`/`BLOCK` enforcement, leader lease fencing, and audited auctioneer hammer overrides.
- **Lot Lifecycle:** Two-person audited `VOIDED` (with void tag reprint), `WITHDRAWN`, `UNSOLD` at session close (carry-over or return-to-fisher per tenant policy), and audited weight corrections blocked after any allocation.
- **Money Paths & GST:** Two-person KYC before payouts, server-side NEFT/NACH payout file export, per-item failure compensating `PAYOUT_REVERSAL` journals, constant-time HMAC Razorpay & Bank Nodal webhooks with replay deduplication, gap-free per-FY GST Tax Invoices & Bills of Supply (PDF + GSTR-1 CSV), and Mode A SaaS billing with legal sign-off gate and grace-period suspension.

---

## Building, Testing & Running

### 1. Go Backend Verification (Real PostgreSQL 16 + Race Detector)
```bash
go -C backend vet ./...
go -C backend build ./...
go -C backend test -race -v -count=1 ./...
```
Point at an external PostgreSQL 16 or PgBouncer instance by exporting `DATABASE_URL_TEST`:
```bash
DATABASE_URL_TEST="postgresql://harbour_app:<pass>@127.0.0.1:6432/harbouros_test" \
  go -C backend test -race -count=1 ./...
```

### 2. Frontend, Deploy Manifest & Supply-Chain Gates
```bash
npm run check:actions   # 40-char SHA-pinned GitHub Actions
npm run check:deploy    # Distroless Go Dockerfile + Cloud Run manifests + real Go harbourctl check-config
npm run check:fast      # Lockfile, tsc --noEmit, EN/ML i18n parity, boundaries, WCAG contrast, unit tests
npm run test:e2e        # Playwright browser E2E suite (uses real Postgres 16 when DATABASE_URL is set)
npm run build           # Production Vite SPA bundle (dist/)
```

### 3. Production Distroless Container
```bash
docker build -t harbouros:latest .
```
The final stage (`gcr.io/distroless/static-debian12:nonroot`) contains **only** the 3 statically compiled Go binaries, `/app/dist`, and `/app/db/migrations` — zero Node.js, zero npm, zero shell, running as `nonroot:nonroot` with `HEALTHCHECK CMD ["/usr/local/bin/harbourctl", "healthcheck"]`.

### 4. Local Preview Dev Server
```bash
npm install
npm run dev
```

---

## Operations & Readiness Documentation

- **[Production Architecture & Privilege Matrix (`docs/ARCHITECTURE.md`)](docs/ARCHITECTURE.md):** Distroless Go runtime diagram, credential ownership, `Pools.Platform` justification, and per-role SQL privilege matrix.
- **[Clean-VM Deployment Guide (`docs/DEPLOY.md`)](docs/DEPLOY.md):** Step-by-step Docker Compose, TLS reverse proxy (`TRUST_PROXY`), one-shot migrations, and refuse-to-boot checklist.
- **[Operations & Restore Runbook (`docs/RUNBOOK.md`)](docs/RUNBOOK.md):** Fresh deploy, migrations, `admin-bootstrap`, MSG91 DLT / Razorpay / Bank Nodal setup, failed payout reconciliation, end-of-day close, and Cloud SQL PITR restore drill.
- **[Final Production Readiness Checklist (`docs/RELEASE_CHECKLIST.md`)](docs/RELEASE_CHECKLIST.md):** Three-column audit (`Done in code` / `Verified by test` / `Requires human`).
- **[Malayalam i18n Native Review List (`docs/I18N_MALAYALAM_REVIEW.md`)](docs/I18N_MALAYALAM_REVIEW.md):** Strings queued for native Malayalam harbour-domain sign-off.
- **[Prometheus Alert Rules (`deploy/prometheus-alerts.yaml`)](deploy/prometheus-alerts.yaml):** Production alert thresholds for outbox lag, dead-letter events, ledger verification failures, 5xx ratio, SSE saturation, and DB pool saturation.
