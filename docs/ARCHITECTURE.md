# HarbourOS Architecture & Architectural Decision Records (ADRs)

HarbourOS is an institutional, multi-tenant digital operating system for government fish landing centres and harbours, designed to enforce the **Kerala Fish Auctioning, Marketing and Maintenance of Quality Act 2021 (Act 16 of 2021)**.

---

## ADR-014: Modular Monolith (`src/server/modules/*`)

### Context
HarbourOS previously consolidated route definitions and business logic into monolithic controllers. As the system expanded to support multiple horizontal runtimes (`web`, `worker`, `jobs`), tight coupling between HTTP routing, business calculations, and direct database execution threatened maintainability, statutory verification, and transaction boundaries.

### Decision
Adopt a strict **Modular Monolith** architecture with clean domain isolation under `src/server/modules/`:
- `auction`: Real-time Dutch and English clock auctions, bid increments, and gavel execution (§11).
- `identity`: PBKDF2/Argon2-hardened operator authentication, session issuance, RBAC enforcement, and DPDP Act 2023 privacy rights.
- `ledger`: Append-only double-entry financial ledger with SHA-256 running hash chaining (§8).
- `lots`: Dockside weighment, species grading, crate RFID pairing, and Gemini multimodal vision assist.
- `masterdata`: Baseline statutory species, harbour buyer rosters, GSTIN validation, and floor price controls.
- `notifications`: Async transactional outbox SMS worker with MSG91 integration and backoff.
- `payouts`: Settlement batch vouchers, direct bank nodal clearing, and UTR reconciliation.
- `platform`: Multi-tenant governance, schema migrations, and Prometheus observability.
- `reports`: Daily harbour secretary balance sheets and statutory compliance audits.
- `sync`: Client offline catch buffers and server outbox event synchronization.
- `tenancy`: Cross-tenant RLS policy boundaries and administrative provisioning.

### Enforcement Rules
1. **Zero Direct SQL Outside Repos**: Routes, services, and UI components never execute raw SQL statements directly. All `.query()` calls are restricted to `src/server/modules/**/repo.ts`, `src/server/adapters/**`, `src/server/ports/db.ts`, and `src/server/platform/seed.ts` (enforced by `npm run check:boundaries`).
2. **Centralized Config & Manifest Parity**: `process.env` is read exclusively in `src/server/config.ts`. Cloud Run manifests (`deploy/cloud-run-web.yaml`, `deploy/cloud-run-worker.yaml`) are tested against `parseEnvConfig()` in CI via `npm run check:deploy`.
3. **Worker Health Listener**: `src/server/entry/worker.ts` binds an HTTP `/healthz` and `/readyz` probe listener on `config.PORT` (`unref()`'d so `SIGTERM` drains cleanly) to satisfy Cloud Run container startup/liveness probes alongside the transactional outbox poll loop.
4. **App Shell & Module Size Limits**: `src/server/app.ts` must remain lean (`<= 150 lines`), and no file inside `src/server/**/*.ts` may exceed `600 lines`.

---

## ADR-015: Single Transaction per Request & DB-Backed Idempotency

### Context
In high-throughput dockside operations, intermittent cellular connectivity causes mobile handhelds and weighing scales to retry requests repeatedly. Furthermore, running multi-instance clusters behind PgBouncer in transaction mode requires that no application state or idempotency keys depend on local process memory.

### Decision
1. **One Transaction Per Request**:
   - Write endpoints execute within a single atomic database transaction (`db.transaction`).
   - Every request is guaranteed `<= 5` round-trips to the database (`X-DB-RoundTrips` header enforced).
2. **DB-Backed Idempotency (`core.idempotency_keys`)**:
   - Requests carrying `Idempotency-Key` write their status (`PENDING` -> `COMMITTED`) and serialized response body to `core.idempotency_keys`.
   - Concurrent retries across distinct container instances await or immediately replay the committed response, preventing duplicate auction settlements or double-charges.
3. **Cross-Instance Auth Rate Limiting (`core.auth_rate_limits`)**:
   - Authentication brute-force protection is enforced via `core.auth_rate_limits` using transactional atomic upserts with rolling 15-minute sliding windows.
4. **Hot-Row Concurrency Tuning (`fillfactor=50`)**:
   - High-update tables (`ledger.heads`, `ledger.accounts`, `auction.sessions`, `harbour.buyers`) use PostgreSQL `fillfactor=50` to guarantee HOT (Heap-Only Tuple) in-page updates without index fragmentation.

---

## ADR-016: Dual-Role Database Permissions & RLS Isolation

### Context
To defend against SQL injection and unauthorized tenant data leakage, the database connection must not operate as a database superuser.

### Decision
- **`harbour_app` Role**: Restricted operational role (`LOGIN, NOBYPASSRLS, NOCREATEDB, NOCREATEROLE`) with zero table-owner privileges, denied access to `core.schema_migrations`, `core.otp_challenges`, and `core.refresh_tokens`, and strictly bound by PostgreSQL Row-Level Security across all **38 tenant-scoped tables** (including Migration `015` `harbour.trip_settlements` / `harbour.trawl_ban_windows` and Migration `016` `auction.live_floor_state` / `auction.live_floor_bids` / `core.realtime_events`).
- **`harbour_platform` Role**: Multi-tenant administrative role used for pre-auth phone/OTP lookups, rotating refresh tokens, migrations, daily ledger anchoring, and cross-tenant governance. Supports two deployment modes via `RLS_PLATFORM_MODE`:
  - `bypassrls` (self-hosted Postgres, default): `harbour_platform` holds `BYPASSRLS`; all 38 tenant tables retain `FORCE ROW LEVEL SECURITY`.
  - `owner` (managed Postgres such as Cloud SQL / RDS / Supabase): `harbour_platform` is `NOBYPASSRLS` and owns the schema tables with `NO FORCE ROW LEVEL SECURITY`, while `harbour_app` remains strictly constrained by RLS on all 38 tenant tables.
- **Fail-Closed Isolation**: When no session context (`set_config('app.tenant_id', ..., true)`) is set, `core.tenant_access_allowed(tenant_id)` evaluates to `false`, returning 0 rows across every tenant table.

---

## ADR-017: Live SSE Auction Floor & Dual-Channel Outbox Dispatch

### Context
5:00 AM harbour auctions involve auctioneer tablets, overhead TV boards, and remote wholesale buyers competing on the same active lot, while fishermen expect immediate SMS/WhatsApp settlement receipts without adding latency to hammer commit transactions.

### Decision
1. **Tenant-Scoped SSE Stream (`/api/v1/events/stream`)**: Broadcasts active lot transitions, competing bids (`POST /api/v1/auction/floor/bid`), and settled hammer allocations to connected tablets and TV displays without polling storms.
2. **Transactional Outbox (`sync.outbox_events`)**: Hammer commits insert notification jobs atomically inside the same DB transaction; `src/server/entry/worker.ts` dispatches them asynchronously via **MSG91 SMS** and **Meta WhatsApp Cloud API** with exponential backoff.

---

## ADR-018: Live PostgreSQL Invariant Proofs (`POST /api/v1/engineering/proofs/:proofKind`)

### Context
Auditors, harbour secretaries, and technical reviewers need runtime verification—not static documentation claims—that concurrency locking, append-only ledger triggers, forced RLS, and leader fencing are actively enforced by the live database instance.

### Decision
Expose four authenticated, real-SQL verification probes (`concurrency-race`, `tamper-attempt`, `rls-isolation`, `fencing-guard`) under `src/server/modules/platform/proofs.ts` that run genuine PostgreSQL transactions (using rolled-back savepoints for tamper probes and micro-lots for 10-way oversell races) and return raw PostgreSQL outputs and measured latencies directly to the Harbour Operations UI.

---

## ADR-019: Distributed Multi-Replica Floor, Buyer Escrow Holds, PG `LISTEN/NOTIFY` Replay & Savepoint Sync (Migration `016`)

### Context
Running multiple stateless API replicas behind Cloud Run or Kubernetes requires zero volatile in-memory floor/bid state, real buyer credit holds during concurrent bidding, cross-replica SSE fanout with reconnect catch-up, real leader lease rotation, server-side cryptographic gate verification, and conflict-isolated offline tablet sync.

### Decision
1. **PostgreSQL-Persisted Live Floor & Atomic Escrow Holds (`auction.live_floor_state`, `auction.live_floor_bids`)**: Active block state and bids persist under RLS. Placing a bid locks `lot -> buyer` (`FOR UPDATE`, matching `allocateLotSale` lock order), reserves `hold_paise` into `harbour.buyers.active_holds_paise`, replaces prior same-lot bids atomically, and releases all lot holds inside `allocateLotSale` or `DELETE /api/v1/auction/floor/bids/:bidId`.
2. **Distributed Leader Lease & Session Lifecycle (`POST /api/v1/auction/sessions/:sessionId/lease` & `/close`)**: Supports same-device TTL renewal, contention rejection (`409 LEASE_HELD_BY_ANOTHER_DEVICE`), failover takeover bumping `fencing_token` monotonically, and atomic session closure with clearing totals.
3. **Cross-Replica PG `LISTEN/NOTIFY` & SSE `Last-Event-ID` Replay (`core.realtime_events`)**: `PgPoolAdapter.subscribeChannel` listens on `harbouros_events`, deduplicates local echoes via a bounded ring, and `GET /api/v1/events/stream` replays missed tenant events via `Last-Event-ID`.
4. **Server-Side Cryptographic QR Gate Pass (`POST /api/v1/lots/verify-qr`)**: Recomputes HMAC-SHA256 signatures using `crypto.timingSafeEqual` and checks §21 inspection and settlement status before clearing harbour exit.
5. **Savepoint-Isolated Offline Sync (`POST /api/v1/sync/commands`) & Outbox DLQ Ops (`POST /api/v1/notifications/outbox/:eventId/requeue`, `/process`)**: Offline batches support `CREATE_LOT`, `INSPECT_LOT`, and `ALLOCATE_SALE` with per-command `SAVEPOINT` quarantine so one conflicted command never rolls back valid sibling commands; admins can requeue dead-lettered notifications and drain pending tenant queues safely via `FOR UPDATE SKIP LOCKED`.



