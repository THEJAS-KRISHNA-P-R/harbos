# HarbourOS End-to-End Engineering Handbook

This document is the complete end-to-end technical and operational guide to **HarbourOS**—covering statutory domain rules, system architecture, all 15 PostgreSQL migrations, every backend module and API surface, all 7 role workspaces, hardware/offline/realtime workflows, security hardening, and production deployment.

---

## 1. Domain & Statutory Compliance Foundation

HarbourOS digitizes daily operations inside government fishing harbours and landing centres governed by the **Kerala Fish Auctioning, Marketing and Maintenance of Quality Act, 2021 (Act 16 of 2021)**.

### 1.1 Exact Integer-Paise Settlement Engine (`src/shared/domain/split.ts`)
Every monetary value in HarbourOS is stored and calculated in **integer paise (`BIGINT` in PostgreSQL, `bigint` in TypeScript)** (`₹1.00 = 100 paise`). Floating-point numbers are never used for prices, weights (`net_grams` in integer grams), commissions, escrow balances, or GST.

Under **Statutory Mode A (`FIXED_SAAS_ONLY`, default)** for a hammer sale of gross value $G$:
1. **Total Statutory Commission (§16):** $C = \lfloor G \times 500 / 10000 \rfloor$ (5.00%)
2. **Fisherman Net Payable:** $F_{\text{net}} = G - C$ (95.00%)
3. **Commission Apportionment (20 / 20 / 40 / 20 of $C$):**
   - **Licensed Auctioneer Share (§16(3)(a)):** $A = \lfloor C \times 2000 / 10000 \rfloor$ (20% of 5% = 1.0% of gross)
   - **Harbour Management Society Fund (§16(3)(b)):** $H = \lfloor C \times 2000 / 10000 \rfloor$ (20% of 5% = 1.0% of gross)
   - **Fisherman Annual Bonus Escrow (§16(3)(c)):** $B = \lfloor C \times 4000 / 10000 \rfloor$ (40% of 5% = 2.0% of gross)
   - **Primary Co-op Society Pool (§16(3)(d)):** $S = C - A - H - B$ (remainder-absorbing so $A + H + B + S \equiv C$ to the single paisa)
4. **Optional Buyer Clearing Fee + 18% GST** (when enabled under legally signed-off commercial policies Modes B/C):
   - Buyer fee $P = \lfloor G \times \text{buyer\_fee\_bps} / 10000 \rfloor$, GST $T = \lfloor P \times 1800 / 10000 \rfloor$.
   - Total debit to buyer receivable account = $G + P + T$, matching the exact sum of all credit entries in `ledger.entries`.

### 1.2 Eight-Point Statutory Allocation Gate (`src/shared/domain/allocate.ts` & `src/server/platform/ledger-service.ts`)
Before any hammer allocation commits, the database transaction validates:
1. **Idempotency Replay:** Duplicate `Idempotency-Key` returns the original committed response without double-posting.
2. **Session Leader Fencing:** `fencing_token >= auction.sessions.fencing_token` (enforced both in application logic and PostgreSQL trigger `trg_allocations_fencing`).
3. **§5 Active Auctioneer Licence:** Licence status must be `ACTIVE` and within `[valid_from, valid_until]`.
4. **§21 Food Safety Clearance:** Lot status must not be `BLOCKED_UNFIT` and `inspection_grade !== 'REJECTED_UNFIT'`.
5. **Pessimistic Row-Lock Inventory Conservation:** `SELECT ... FROM auction.lots FOR UPDATE` verifies `available_boxes >= boxesRequested`.
6. **§19 Floor Price Enforcement:** Compares `pricePerKgPaise` against `harbour.species.floor_price_paise_per_kg`; records audit warning in `WARN` mode or rejects with `400 FLOOR_PRICE_VIOLATION` in `BLOCK` mode.
7. **Buyer Escrow & Credit Headroom:** Locks `harbour.buyers FOR UPDATE` and verifies `escrow_balance_paise + approved_credit_paise - unsettled_payables_paise - active_holds_paise >= totalBuyerDebitPaise`.
8. **Cryptographic Double-Entry Posting:** Locks `ledger.heads FOR UPDATE`, increments `entry_seq`, computes `row_hash = SHA-256(canonical_payload | prev_hash)` for every debit and credit leg, verifies `SUM(debits) === SUM(credits)`, and updates account balances atomically.

---

## 2. System Architecture & Runtime Topology

HarbourOS is structured as a **strict Modular Monolith** with three clean production entrypoints built from one TypeScript codebase:

| Runtime | Entrypoint | Responsibility |
| :--- | :--- | :--- |
| **HTTP API + SPA Server** | `src/server/entry/web.ts` | Serves Express 4 REST/SSE API (`/api/v1/*`, `/healthz`, `/readyz`) and pre-built Vite static bundle (`dist/`). |
| **Transactional Outbox Worker** | `src/server/entry/worker.ts` | Polls `sync.outbox_events` with exponential backoff and dispatches notifications over **MSG91 SMS** and **Meta WhatsApp Cloud API**; exposes an `unref()`'d HTTP `/healthz` + `/readyz` probe listener for Cloud Run. |
| **Operational CLI Jobs** | `src/server/entry/jobs.ts` | Executes scheduled jobs: daily SHA-256 ledger head anchoring (`ledger.daily_anchors` + sink/webhook), chain verification, and retention cleanup of expired OTP/refresh/idempotency rows. |
| **Local Dev Server** | `server.ts` | Mounts Express API + Vite dev middleware on port `3000` using embedded PGlite (or PostgreSQL if `DATABASE_URL` is provided). |

### 2.1 Backend Domain Modules (`src/server/modules/*`)
Static boundary checks (`scripts/check-boundaries.ts`) enforce that modules communicate only through their `index.ts` barrel, SQL `.query()` calls live exclusively inside `repo.ts` / `adapters/**` / `ports/db.ts` / `seed.ts`, and `process.env` is read solely in `src/server/config.ts`.

1. **`auction`** — Live floor state (`GET/POST /api/v1/auction/floor/*`), SSE broadcast of bids & active lots, leader lease fencing, and hammer allocation (`POST /api/v1/lots/:lotId/allocate`).
2. **`identity`** — Phone OTP challenge/verify, cross-instance sliding-window rate limiting (`core.auth_rate_limits`), short-lived JWT access tokens + rotating `HttpOnly` refresh cookies (`core.refresh_tokens`), scrypt-salted supervisor PINs, operator profile/locale/consent, session regional anomaly history, and DPDP Act 2023 data export & erasure.
3. **`ledger`** — Streaming `O(1)`-memory SHA-256 chain verification (`GET /api/v1/ledger/verify`), keyset-paginated journals, dual-key compensating reversals (`POST /api/v1/ledger/reversals`), and UTR import audit history.
4. **`lots`** — Dockside catch lot creation (`POST /api/v1/lots`), HMAC-SHA256 QR signatures, audited tag reprints (`POST /api/v1/lots/:lotId/reprint`), §21 quality inspection (`POST /api/v1/lots/:lotId/inspect`), and optional Gemini vision quality assist (`POST /api/v1/lots/:lotId/ai-assist`).
5. **`masterdata`** — CRUD, soft-deactivation, and bulk CSV import for Co-op Societies, Fishermen, Vessels, Buyers, §5 Auctioneer Licences, Species & §19 Floor Prices, and Auction Sessions.
6. **`notifications`** — Transactional outbox inspector (`GET /api/v1/notifications/outbox`) and dual-channel SMS + Meta WhatsApp Cloud API dispatch.
7. **`payouts`** — Fisherman payout batch creation, individual & bulk UTR reconciliation, buyer receivable receipt clearing, pre-DB HMAC-authenticated Bank Nodal webhook (`POST /api/v1/webhooks/bank-nodal`), signed NPCI UPI Escrow top-up webhook (`POST /api/v1/webhooks/upi-topup`), and persisted Boat Trip "Panku" settlements (`GET/POST /api/v1/trip-settlements`).
8. **`platform`** — `/healthz`, `/readyz`, Prometheus metrics (`/api/v1/metrics`), migration & balance audits, cross-harbour benchmarks, keyset audit logs, and **Live PostgreSQL Engineering Proofs** (`POST /api/v1/engineering/proofs/:proofKind`).
9. **`reports`** — §22 statutory return CSV/JSON generation, daily secretary balance sheets, shadow-pilot diff reconciliation (`POST /api/v1/reports/shadow-diff`), Monsoon Trawl-Ban governance (`GET/POST /api/v1/governance/trawl-ban`), and HMAC-signed Audit Archive export (`GET /api/v1/governance/audit-archive`).
10. **`sync`** — Idempotent offline catch queue replay (`POST /api/v1/sync/commands`).
11. **`tenancy`** — Multi-tenant harbour provisioning, user management, statutory policy sign-off transitions, and role-filtered `/api/v1/bootstrap`.

---

## 3. Database Schema, Migrations & Invariants (`db/migrations/`)

HarbourOS ships **20 immutable SQL migrations (`001`–`020`)** across 6 schemas (`core`, `harbour`, `auction`, `ledger`, `sync`, `payments`) with **50 tenant-scoped RLS tables**:

| # | Migration File | Purpose |
| :--- | :--- | :--- |
| `001` | `001_harbouros_schema.sql` | Core tenancy, harbour masterdata, auction lots/sessions/allocations, double-entry ledger, and sync outbox tables. |
| `002` | `002_rls_and_roles.sql` | Least-privilege `harbour_app` (`NOBYPASSRLS`) and `harbour_platform` roles + baseline RLS policies. |
| `003` | `003_ledger_hash_triggers.sql` | `BEFORE UPDATE OR DELETE` immutability triggers (`APPEND_ONLY_VIOLATION`) on `ledger.journals` & `ledger.entries`. |
| `004` | `004_auction_leases_and_fencing.sql` | Pit leader lease table and `trg_allocations_fencing` trigger (`STALE_FENCING_TOKEN`). |
| `005` | `005_sdk_partners_and_webhooks.sql` | Partner SDK API keys and bank nodal webhook registry. |
| `006` | `006_high_traffic_covering_indexes.sql` | Hot dockside covering indexes for lots, allocations, and ledger queries. |
| `007` | `007_auth_and_sessions.sql` | `core.otp_challenges`, `core.refresh_tokens`, and operator auth metadata. |
| `008` | `008_rls_failclosed_and_idempotency.sql` | Fail-closed `core.tenant_access_allowed(tenant_id)` + DB-backed `core.idempotency_keys`. |
| `009` | `009_statutory_ledger_and_payouts.sql` | Statutory Modes A/B/C split fields, payout batches, and UTR clearing columns. |
| `010` | `010_rls_strict.sql` | `FORCE ROW LEVEL SECURITY` hardening across tenant tables. |
| `011` | `011_rls_no_guc_bypass.sql` | Eliminates unsafe session-level GUC bypass; enforces transaction-local `set_config('app.tenant_id', $1, true)`. |
| `012` | `012_scale_and_pilot.sql` | `fillfactor=50` HOT-update tuning on hot rows + cross-instance `core.auth_rate_limits`. |
| `013` | `013_tenant_short_codes_and_lot_counter.sql` | Atomic per-tenant lot code counter (`harbour.lot_counters`) and harbour short codes (`MUN`, `BEY`, etc.). |
| `014` | `014_rls_lot_counter_and_scale_indexes.sql` | Permissive RLS on `harbour.lot_counters` and scale-tested composite covering indexes. |
| `015` | `015_trip_ledger_and_trawl_ban.sql` | `harbour.trip_settlements` (persisted boat crew "panku" splits) and `harbour.trawl_ban_windows` (seasonal trawl-ban governance), both protected with `ENABLE + FORCE ROW LEVEL SECURITY`. |
| `016` | `016_distributed_floor_holds_and_realtime.sql` | `auction.live_floor_state`, `auction.live_floor_bids` (atomic buyer `active_holds_paise` reservation & release), and `core.realtime_events` (PostgreSQL `LISTEN/NOTIFY` cross-replica fanout + SSE `Last-Event-ID` replay), all protected with `ENABLE + FORCE ROW LEVEL SECURITY`. |
| `017` | `017_beneficiary_bank_and_payments.sql` | `harbour.beneficiary_bank_accounts` (AES-256-GCM envelope encryption + KYC), server-side payout batch lifecycle columns, `payments.payment_intents`, and `payments.webhook_events` (`ENABLE + FORCE ROW LEVEL SECURITY`). |
| `018` | `018_business_day_lot_lifecycle_and_floors.sql` | Tenant `timezone` (default `Asia/Kolkata`), `auction.floors` multi-floor pits & server-clock Dutch clock state, and lot lifecycle (`VOIDED`, `WITHDRAWN`, `UNSOLD`, pre-allocation weight correction). |
| `019` | `019_bonus_escrow_release.sql` | Configurable annual §16(3)(c) Fisher Bonus Escrow release runs (`harbour.bonus_release_runs`, `harbour.bonus_release_items`) with two-operator approval (`ENABLE + FORCE ROW LEVEL SECURITY`). |
| `020` | `020_phase4_ops_templates_gst_saas.sql` | `core.notification_templates` (DLT EN/ML Unicode registry), `ledger.invoice_sequences`, `ledger.gst_documents`, `ledger.gst_document_lines`, `core.saas_subscriptions`, and `ledger.saas_invoices` (**50 tenant-scoped RLS tables total**). |

### Dual-Role Pool & PgBouncer Transaction-Mode Contract
- Every tenant HTTP request runs inside `withTenant(db, tenantId, fn)` which executes `SELECT set_config('app.tenant_id', $1, true)` strictly scoped to the current transaction—100% compatible with PgBouncer `pool_mode = transaction`.
- If `app.tenant_id` is unset or mismatched, `core.tenant_access_allowed(tenant_id)` evaluates to `false` (fail-closed, returning 0 rows).

---

## 4. Complete 7-Workspace Operational Flows (`src/web/workspaces/`)

All 7 workspaces are lazy-loaded, RBAC-gated at both route and API layers, bilingual (**English / Malayalam** with enforced key parity), and zero-horizontal-scroll down to 390px mobile viewports:

1. **Dockside Weighing & Lots (`/w/weighing`)**
   - Live Monsoon Trawl-Ban warning banner whenever a ban window is active for the harbour.
   - Vessel QR scanner, crate tare weight calculator (`CrateTareCalculatorPanel.tsx`), and hardware digital scale integration via **Web Serial API** and **Web Bluetooth (BLE)** (`src/web/lib/scale-hardware.ts`).
   - Generates HMAC-SHA256 signed dockside lot tags with dedicated `@media print` 58mm/80mm thermal receipt styling (`DocksidePrintSlip.tsx`) plus direct **Web Serial / Web Bluetooth ESC/POS thermal printer bridge** (`thermal-printer-bridge.ts`).
   - Works offline: dockside catches queue locally in **IndexedDB** (`src/web/lib/offline-queue.ts`) with client-generated `Idempotency-Key`s and replay automatically when cellular signal returns.
2. **Quality Inspection (`/w/inspector`)**
   - §21 organoleptic grading, core temperature recording, QIM freshness checklist & downloadable Export Quality Certificate (`QimChecklistAndCert.tsx`).
   - Marking a lot `REJECTED_UNFIT` immediately blocks it from auction allocation.
   - Optional advisory Gemini multimodal vision assist (`POST /api/v1/lots/:lotId/ai-assist`, disabled unless `LLM_PROVIDER=gemini`).
3. **Auction Pit Pad & TV Display (`/w/pit`)**
   - Supports **Physical Shout**, **Dutch Descending Clock**, and **Hybrid Remote** modes.
   - Live SSE floor synchronization (`/api/v1/events/stream`) broadcasts active lot switches and competing buyer bids in real time across tablets and the full-screen **Auction Hall TV Display**.
   - Monotonic leader lease fencing prevents split-brain double-selling if an old tablet reconnects.
4. **Wholesale Buyer Clearing (`/w/buyer`)**
   - Live escrow + credit headroom progress bar, remote bidding on active pit lots, and one-click **Instant UPI Escrow Top-Up** backed by signed NPCI webhook verification (`POST /api/v1/webhooks/upi-topup`).
   - Generates tamper-evident **Dockside Gate Passes** (verifiable at the harbour exit gate via HMAC hash), GST invoices, and MPEDA/EU catch traceability dossiers.
5. **Fisher Passbook & Trip Ledger (`/w/fisher`)**
   - Itemized 95/5 settlement breakdown per lot, running 40% annual bonus escrow balance, and **Malayalam Web Speech API audio readout** for dockside accessibility.
   - Persistent **Boat Trip "Panku" Crew Share Calculator** (`TripCrewShareCard.tsx`) saving diesel, ice, harbour fee, owner/crew split percentages, and net crew-head payout to `harbour.trip_settlements`.
6. **Harbour Operations & Accounting (`/w/harbour`)**
   - **Maritime Navy Command Hero** displaying Gross Cleared Turnover, settled weight, 40% bonus escrow, UTR clearing progress, verified SHA-256 chain head, and one-click triggers for **Live 5:00 AM Auction Rush** and **Prove Engineering**.
   - **SVG Clearing Analytics (`HarbourClearingCharts.tsx`)**: Cleared ₹/kg vs. §19 statutory floor comparison bars and exact Act 16 95/5 apportionment strip.
   - **Live Mandi Ticker**, **Gate Pass Verifier Modal**, **WhatsApp Daily Shift Briefing**, **Payout Batch CSV Export** (Federal Bank, SBI, HDFC, Generic NEFT), **Bulk UTR CSV Reconciliation**, **Dual-Key Reversals**, **§22 Statutory Returns**, **Trawl-Ban Governance**, **Signed Audit Archive Download**, **Outbox Delivery Monitor**, and **Regional Login Anomaly History**.
7. **Platform Super-Admin (`/w/platform`)**
   - Cross-harbour live benchmarks, new harbour tenant onboarding, statutory commercial policy governance, migration status, and global ledger audit visibility.

---

## 5. Live Engineering Verification Endpoints

`POST /api/v1/engineering/proofs/:proofKind` (authorized for `HARBOUR_ADMIN`, `ACCOUNTANT`, `SUPER_ADMIN`) executes real PostgreSQL probes on demand:

| `proofKind` | Real PostgreSQL Test Executed | Invariant Proven |
| :--- | :--- | :--- |
| `concurrency-race` | Creates an ephemeral 5-box (5 kg) micro-lot and fires 10 simultaneous `allocateLotSale` calls via `Promise.allSettled`. | Exactly 5 commit, 5 fail (`INSUFFICIENT_BOXES`), `available_boxes === 0`, SHA-256 chain verified. |
| `tamper-attempt` | Inside `SAVEPOINT tamper_probe_sp`, runs `UPDATE ledger.entries SET amount_paise = amount_paise + 100`. | PostgreSQL throws `APPEND_ONLY_VIOLATION` (`P0001`); 0 rows mutated; chain intact. |
| `rls-isolation` | Under `harbour_app` (`rolbypassrls = false`), sets `app.tenant_id` to a random foreign tenant and counts `ledger.entries` & `auction.lots`. | Returns `0` entries and `0` lots despite active rows in caller's tenant. |
| `fencing-guard` | Calls `allocateLotSale` with `fencingToken = currentToken - 1` against an open lot. | Rejected with `STALE_FENCING_TOKEN`; split-brain double-sell impossible. |

---

## 6. Security, Privacy & Supply-Chain Controls

- **Default-Deny RBAC:** Every API route is explicitly declared in `ROUTE_RBAC_MATRIX` (`src/shared/contracts/rbac.ts`) across 8 roles; unmapped routes are denied by default.
- **Token & Cookie Discipline:** Short-lived JWT access tokens live only in JS memory; refresh tokens rotate on every use inside `HttpOnly; SameSite=Strict; Path=/api/v1/auth` cookies (`core.refresh_tokens`).
- **Pre-DB Webhook HMAC Authentication:** Both `POST /api/v1/webhooks/bank-nodal` (`X-Bank-Signature`) and `POST /api/v1/webhooks/upi-topup` (`X-UPI-Signature`) verify constant-time HMAC-SHA256 signatures before acquiring a tenant DB transaction.
- **Strict Production CSP & Security Headers:** Zero `'unsafe-inline'` or `'unsafe-eval'`, `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, prod-only HSTS, `Permissions-Policy`, and `Cross-Origin-Resource-Policy: same-origin`.
- **DPDP Act 2023 Compliance:** Consent audit trail, operator JSON data export, and reversible-free personal data erasure.
- **Supply-Chain Hygiene:** All GitHub Actions are pinned to 40-char peeled commit SHAs (`npm run check:actions`), Gitleaks scans for leaked credentials, and OWASP ZAP runs nightly baseline scans.

---

## 7. Testing Pyramid, CI Gates & Production Deployment

### 7.1 Verification Commands
```bash
npm run check:fast        # Lockfile, tsc, i18n parity, boundaries, 22 WCAG contrast pairs, deploy parity, unit tests
npm test                  # Characterization, unit, DB (ledger/RLS/concurrency/peak-rush), API compliance, multi-instance
npm run check:openapi     # Ensures docs/openapi.json matches live Express routes
npm run build             # Production Vite client bundle
npm run check:budget      # Enforces <= 1500 KB total JS/CSS budget
npx playwright test       # End-to-end browser verification (1440px desktop + 390px mobile)
```

### 7.2 Cloud-Agnostic Deployment
- **Container:** Multi-stage Node 22 `Dockerfile` builds the SPA + runs either `src/server/entry/web.ts` or `src/server/entry/worker.ts`.
- **Cloud Run Manifests:** `deploy/cloud-run-web.yaml` and `deploy/cloud-run-worker.yaml` are continuously validated against `src/server/config.ts` via `npm run check:deploy` so missing secrets or env drift fail CI before deployment.
- **Production Environment Variables:** Copy `.env.example` and configure `DATABASE_URL`, `PLATFORM_DATABASE_URL`, `JWT_SECRET`, `QR_HMAC_SECRET`, `BANK_WEBHOOK_SECRET`, `UPI_WEBHOOK_SECRET`, and optional `MSG91_*` / `WHATSAPP_*` / `GEMINI_API_KEY` credentials via your secret manager (GCP Secret Manager, AWS Secrets Manager, or Vault).
