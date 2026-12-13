# HarbourOS

**Multi-tenant statutory fisheries auction, dockside weighing, and double-entry clearing house engineered for the Kerala Fish Auctioning, Marketing and Maintenance of Quality Act, 2021 (Act 16 of 2021).**

HarbourOS replaces informal, paper-and-cash fish landing auctions with an auditable, sub-second digital clearing engine built for wet 5:00 AM harbour floors—combining **hardware scale/printer bridges**, **live SSE auction pits**, **cryptographically hash-chained double-entry accounting**, and **fail-closed PostgreSQL Row-Level Security**.

---

## 30-Second Reviewer Walkthrough

Start the app locally (`npm run dev` on `http://localhost:3000`) and verify the engineering claims live in the browser—no slide deck required:

1. **Click `Run 5:00 AM Auction Rush`** in the Maritime Navy Command Hero on the Harbour Overview.
   - Executes **5 real sequential API transactions** against PostgreSQL: weighs & HMAC-signs a 150 kg catch lot → passes §21 food safety inspection → broadcasts competing bids over the live SSE pit floor → drops the hammer with atomic 95/5 double-entry journal posting → re-verifies the entire SHA-256 ledger hash chain. Watch Gross Cleared Turnover, the SVG price-vs-floor chart, and the Live Mandi Ticker update live.
2. **Click `Prove Engineering`** right beside it and hit **`Run All 4 Live Proofs`**.
   - Fires **4 real PostgreSQL invariant probes** (`POST /api/v1/engineering/proofs/:proofKind`) and prints raw database output + latency:
     - **10-Way Concurrency Oversell Race:** 10 simultaneous `allocateLotSale` transactions compete for 5 boxes under `SELECT ... FOR UPDATE`; proves exactly 5 commit, 5 fail with `INSUFFICIENT_BOXES`, and 0 boxes oversell.
     - **Append-Only Ledger Tamper Block:** Attempts a real `UPDATE ledger.entries` inside a savepoint and captures PostgreSQL's `APPEND_ONLY_VIOLATION` trigger exception.
     - **Forced Row-Level Security Isolation:** Queries `ledger.entries` & `auction.lots` under `harbour_app` (`NOBYPASSRLS`) with a foreign tenant context and proves `0` rows leak.
     - **Split-Brain Leader Fencing Guard:** Attempts an allocation with a stale auctioneer epoch token and captures PostgreSQL's `STALE_FENCING_TOKEN` rejection.
3. **Switch roles in the top bar** (`HMS Admin`, `Weighing`, `QC Inspector`, `Auctioneer`, `Buyer #101`, `Vessel Owner`, `Accountant`, `Super Admin`) to inspect all **7 RBAC-isolated workspaces**, live bilingual English / Malayalam (`മലയാളം`) switching, thermal 58mm/80mm dockside slips, and the SHA-256 Ledger Inspector drawer.

---

## System Architecture

```mermaid
flowchart LR
  subgraph Client["React 19 + Vite PWA (7 Lazy-Loaded Role Workspaces · EN / മലയാളം)"]
    W1["Dockside Weighing\nWeb Serial / BLE Scale\nESC/POS Thermal Print"]
    W2["Auction Pit & TV Board\nLive SSE Bids · Dutch Clock\nLeader Lease Fencing"]
    W3["QC · Buyer · Fisher\nHarbour Admin · Platform"]
    IDB["Offline IndexedDB Queue\n& Versioned Masterdata Cache\nStaleness Banner + SW Reload"]
  end

  subgraph API["Express 4 Bundled Monolith (dist/server/web.js · 17 Modules)"]
    AUTH["OTP + Rotating HttpOnly Refresh\nDefault-Deny RBAC Matrix"]
    SVC["Single-Tx Services\nInteger-Paise BigInt Engine\nHMAC Webhook Verifiers"]
    SSE["Live Floor SSE Hub\n/api/v1/events/stream (15s Heartbeat)"]
    OBS["Prometheus /api/v1/metrics\nSentry ErrorReporter (opt-in)"]
  end

  subgraph DB["PostgreSQL 16 (20 Immutable Migrations · Dual-Role Pools)"]
    APP["harbour_app (NOBYPASSRLS)\nTenant Tables · FORCE RLS"]
    TRG["Triggers: Append-Only Ledger\nSHA-256 Chain · Fencing Guard"]
    OUT["sync.outbox_events\nTransactional Outbox"]
  end

  subgraph Worker["Background Worker (dist/server/worker.js)"]
    DSP["Exponential Backoff Dispatcher\nMSG91 SMS · Meta WhatsApp Cloud\nPayment Intent Reconciler"]
  end

  W1 & W2 & W3 --> AUTH --> SVC
  IDB -.-> SVC
  SSE --> W2 & W3
  SVC --> APP --> TRG
  SVC --> OUT --> DSP
  API -.-> OBS
```

---

## Statutory Clearing Formula (Kerala Act 16 of 2021)

Every single currency calculation lives in pure, dependency-free `BigInt` integer-paise arithmetic (`src/shared/domain/split.ts`)—zero floating-point drift.

| Statutory Component | Act 16 Basis | Allocation | Ledger Account |
| :--- | :--- | :--- | :--- |
| **Fisherman Net Settlement** | §16(1) | **95.0%** of Gross Hammer | `2010-FSH-*` (`FISHERMAN_PAYABLE`) |
| **Fisher Annual Bonus Escrow** | §16(3)(c) | **40%** of 5% commission (**2.0%** gross) | `2300-FSH-*` (`FISHERMAN_BONUS_ESCROW`) |
| **Licensed Auctioneer Fee** | §16(3)(a) | **20%** of 5% commission (**1.0%** gross) | `2150-LIC-*` (`AUCTIONEER_PAYABLE`) |
| **Harbour Management Society** | §16(3)(b) | **20%** of 5% commission (**1.0%** gross) | `2100-HMS` (`HMS_FUND`) |
| **Primary Co-op Society Pool** | §16(3)(d) | **20%** of 5% commission (**1.0%** gross) | `2200-COOP` (`COOP_SOCIETY_FUND`) |

Additional statutory controls enforced at the database and domain boundary:
- **Commercial Modes A / B / C:** Defaults strictly to **Mode A (`FIXED_SAAS_ONLY`)**; revenue-share modes require recorded legal sign-off (`docs/LEGAL_REVIEW.md`).
- **§5 Auctioneer Licensing:** Expired or inactive licences are rejected at hammer time.
- **§19 Statutory Floor Prices:** Configurable `WARN` or `BLOCK` enforcement per harbour against per-species reserve schedules.
- **§21 Food Safety Gate:** Lots graded `REJECTED_UNFIT` are permanently blocked from entering the auction pit.
- **§22 Statutory Returns & Dual-Key Reversals:** Original journals are immutable; corrections require two-operator approval (`ACCOUNTANT` + `HARBOUR_ADMIN` supervisor PIN) posting balanced compensating contra-entries.
- **Monsoon Trawl-Ban Governance:** Active seasonal ban windows propagate live warnings to the Dockside Weighing Desk and Harbour Admin dashboard.
- **DPDP Act 2023 Controls:** Built-in operator consent logging, personal data JSON export, and pseudonymized erasure (`GET /api/v1/privacy/export`, `POST /api/v1/privacy/erase`).

---

## End-to-End Capabilities Built

| Domain | Capabilities |
| :--- | :--- |
| **Dockside Weighing (`/w/weighing`)** | Vessel QR scan, crate tare calculator, Web Serial & Web Bluetooth (BLE) digital scale bridge, HMAC-SHA256 signed lot tags, 58mm/80mm print-friendly thermal slips, direct Web Serial/BT ESC/POS printing, audited reprints, role-scoped IndexedDB masterdata cache (version-stamped with staleness banner + Service Worker offline reload), offline IndexedDB catch queueing, and live Monsoon Trawl-Ban banner. |
| **Quality Inspection (`/w/inspector`)** | Kerala Act 16 §21 organoleptic & core temperature check, QIM freshness scorecard & export certificate generator, permanent `REJECTED_UNFIT` auction block, and optional advisory Gemini multimodal vision assist (`LLM_PROVIDER=gemini`, disabled by default). |
| **Auction Pit & TV Display (`/w/pit`)** | Multi-floor concurrent pits (`auction.floors`), physical shout, server-clock Dutch descending auction with atomic first-stop winner, hybrid remote bidding with hammer winning-bid matching & audited auctioneer override, live SSE floor streaming (15s heartbeats + `Last-Event-ID` reconnect), leader lease fencing tokens, single-click hammer allocation with 8-point statutory validation, and full-screen Auction Hall TV Display mode. |
| **Wholesale Buyer Portal (`/w/buyer`)** | Real-time escrow + credit headroom meter, live remote bid placement, server-mapped Razorpay payment intents & HMAC-verified webhook escrow crediting (`POST /api/v1/buyers/:buyerId/payment-intents`, `POST /api/v1/webhooks/payments/razorpay`), role-scoped purchase/dues summary, HMAC-verified Dockside Gate Passes, GST invoices, and EU/MPEDA catch traceability dossiers. |
| **Fisher Passbook (`/w/fisher`)** | Role-scoped fisher passbook (`/api/v1/fishers/:fishermanId/passbook`), transparent 95/5 split cards, 40% annual bonus escrow passbook, Malayalam Web Speech audio readout, and persisted Boat Trip "Panku" Crew Share Ledger (`harbour.trip_settlements`) with fuel/ice/harbour deductions. |
| **Harbour Admin & Accounting (`/w/harbour`)** | Operator management (role/name/entity edits, instant session revocation, OTP lockout clear, `scrypt` supervisor PIN reset), SMS/WhatsApp DLT template registry (EN + ML Unicode), server-side GST Tax Invoices (CGST+SGST / IGST) & Bills of Supply (PDF) + monthly GSTR-1 CSV export, encrypted beneficiary bank account registry (RazorpayX penny-drop & audited two-operator manual KYC), server-generated bank payout files (`FEDERAL_BANK`, `SBI_CINB`, `RAZORPAYX`), payout batch lifecycle & failed-item compensating journals, configurable annual Fisher Bonus Escrow release with two-person approval, IST business-day reporting (<= 92-day streaming RFC 4180 CSV), dual-key reversals, §22 statutory returns, trawl-ban governance, signed audit archive export, and demo-gated Rush/Proof console (404 in production). |
| **Platform Governance (`/w/platform`)** | Multi-tenant harbour onboarding, read-only tenant suspension, secret-redacted tenant offboard export (`npm run tenant:export` & UI), Mode A SaaS subscription billing (monthly GST invoices + grace-period suspension & auto-restore), `npm run admin:bootstrap` first super-admin CLI, statutory policy management, live cross-harbour benchmarks, migration & journal-balance audit views, and operator regional login anomaly detection. |
| **Field Reliability & Observability** | Version-stamped role-scoped IndexedDB masterdata cache + staleness banner + Service Worker offline reload; opt-in Sentry Envelope v7 error reporting (`SENTRY_DSN`, off by default, secret-scrubbed); Prometheus `GET /api/v1/metrics` (`Accept: text/plain`) exposing outbox `PENDING` max age, `DEAD_LETTER` count, ledger-verify status, HTTP 5xx rate, SSE clients per tenant, and DB pool saturation; example alert rules in `deploy/prometheus-alerts.yaml`. |

---

## Verified Engineering Quality & Benchmarks

| Gate / Suite | Command | What It Proves |
| :--- | :--- | :--- |
| **Fast Static & Unit Gate** | `npm run check:fast` | Lockfile sync, strict `tsc --noEmit`, EN/ML i18n parity, module/SQL/`process.env`/zero-hex architectural boundaries, 22 WCAG 2.1 AA/AAA token contrast checks, Cloud Run manifest-config parity, and **124+ unit tests**. |
| **Full Backend Suite** | `npm test` | Characterization, unit, PostgreSQL/PGlite DB, API compliance, multi-tenant RLS isolation, peak-rush 25-buyer + 12-way concurrency load, multi-instance idempotency, GST/SaaS billing, and Phase 5 observability tests. |
| **Real-Browser Playwright E2E** | `npx playwright test` | Mobile 390px zero-horizontal-scroll, RBAC workspace isolation, end-to-end dock-to-ledger clearing, offline IndexedDB reload + weighing + staleness banner, live 5:00 AM rush, and live PostgreSQL invariant proofs. |
| **PostgreSQL + PgBouncer** | `scripts/ci-pgbouncer.sh` | Full test suite + live verification of **50 tenant-scoped RLS tables** across 6 schemas behind real PgBouncer in `pool_mode = transaction`. |
| **Scale & Contention Baseline** | `scripts/scale-fixture.ts` | 126k ledger rows: 13/13 `EXPLAIN` plans p95 `< 8 ms`; 60s two-instance mixed load p95 `131 ms` with `0` 5xx and `0` oversell. |
| **Supply-Chain & Security** | `npm run check:actions` | 40-char SHA-pinned GitHub Actions, Gitleaks secret scanning, strict zero-inline-script production CSP, and nightly OWASP ZAP baseline scan. |

---

## Quick Start

### 1. Local Development (Zero External Dependencies — Embedded PGlite)

```bash
npm install
npm run dev
```

Open **`http://localhost:3000`**. On first launch in development (`DEMO_MODE=true`), HarbourOS automatically runs all **20 SQL migrations (`001`–`020`)** and seeds the **Munambam Fishing Harbour (`munambam-demo`)** dataset with 10 lots, 7 actively traded species, 6 wholesale buyers, 4 vessels, verified beneficiary bank accounts, balanced double-entry journals, and both reconciled and pending bank payout batches. Production deployments (`NODE_ENV=production`) skip demo seeding, return `404` on all demo/proof routes, run the bundled multi-stage `Dockerfile` (`dist/server/web.js` + `dist/server/worker.js`), and bootstrap the first `SUPER_ADMIN` via `npm run admin:bootstrap`.

### 2. Local PostgreSQL 16 (Production Parity)

```bash
export DATABASE_URL="postgres://harbour_app:app_pass@127.0.0.1:5432/harbouros"
export PLATFORM_DATABASE_URL="postgres://harbour_platform:plat_pass@127.0.0.1:5432/harbouros"
npm run migrate
npm run seed
npm run dev
```

### 3. Production Build & Full Verification

```bash
npm run check:fast          # ~15s: tsc, i18n, boundaries, contrast, deploy manifests, unit tests
npm test                    # Full backend + DB + API + concurrency test suite
npm run build && npm run check:budget
npx playwright test         # Browser E2E suite (desktop + 390px mobile)
```

---

## Complete Documentation Index

| Document | Purpose |
| :--- | :--- |
| **[`docs/END_TO_END_GUIDE.md`](docs/END_TO_END_GUIDE.md)** | **Complete end-to-end engineering handbook**: domain math, architecture, all 20 migrations, all 7 workspaces, hardware/offline/realtime flows, security model, and operations. |
| **[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)** | Architectural Decision Records (ADR-014 through ADR-019): modular monolith, single-tx idempotency, dual-role RLS, realtime PG `LISTEN/NOTIFY` + `Last-Event-ID` replay, atomic escrow holds, and leader leases. |
| **[`docs/CODEBASE.md`](docs/CODEBASE.md)** | File-by-file repository map, 17 backend modules, boundary rules, script inventory, and launch criteria. |
| **[`docs/LEGAL_REVIEW.md`](docs/LEGAL_REVIEW.md)** | Statutory sign-off memo for Kerala Act 16 of 2021 Modes A/B/C and DPDP Act 2023 compliance. |
| **[`docs/RUNBOOK.md`](docs/RUNBOOK.md)** | Fresh deploy, migration, admin bootstrap, provider setup, failed payouts, end-of-day close, PITR restore drill, Prometheus/Sentry alerting, and 3-column launch checklist. |
| **[`docs/I18N_MALAYALAM_REVIEW.md`](docs/I18N_MALAYALAM_REVIEW.md)** | Native Malayalam reviewer sign-off sheet covering workspace titles, Act 16 statutory notices, dockside/pit terminology, and DLT Unicode SMS templates. |
| **[`deploy/prometheus-alerts.yaml`](deploy/prometheus-alerts.yaml)** | Example Prometheus alerting rules for ledger verification, outbox lag/dead-letters, 5xx error rate, SSE client surges, and DB pool saturation. |
| **[`docs/SLO.md`](docs/SLO.md)** & **[`docs/CAPACITY.md`](docs/CAPACITY.md)** | Service Level Objectives, latency budgets, and measured PostgreSQL/PgBouncer capacity data. |
| **[`docs/FIRST_MORNING.md`](docs/FIRST_MORNING.md)** & **[`docs/PILOT_KIT.md`](docs/PILOT_KIT.md)** | Harbour secretary pilot deployment kit and shadow-pilot zero-drift reconciliation runbook. |
| **[`docs/PORTABILITY.md`](docs/PORTABILITY.md)** | Cloud-agnostic deployment instructions (Cloud Run, AWS ECS/RDS, on-prem Kubernetes/Docker). |
| **[`docs/openapi.json`](docs/openapi.json)** | Machine-generated OpenAPI 3.1 contract (124 routes) verified against runtime routes (`npm run check:openapi`). |
