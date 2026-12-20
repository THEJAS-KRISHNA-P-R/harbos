# HarbourOS Production Architecture

HarbourOS is a multi-tenant statutory fisheries auction clearing house enforcing the **Kerala Fish Auctioning, Marketing and Maintenance of Quality Act, 2021 (Act 16 of 2021)** using integer-paise double-entry accounting and a SHA-256 hash chain.

Production runs **zero Node.js, zero Express, and zero shell**: a single non-root distroless container image (`gcr.io/distroless/static-debian12:nonroot`) ships three statically compiled Go 1.24 binaries (`harbouros-api`, `harbouros-worker`, `harbourctl`), the pre-built React 19 + Vite PWA (`STATIC_DIR=/app/dist`), and SQL migrations (`/app/db/migrations`).

---

## Production Runtime Diagram (One Box per Process)

```text
                        HTTPS (TLS termination)
                                  │
                                  ▼
              ┌───────────────────────────────────────┐
              │       Reverse Proxy / Load Balancer   │
              │  (Cloud Run LB / Caddy / Nginx)       │
              │  Credential: TLS cert only            │
              └───────────────────┬───────────────────┘
                                  │ HTTP :8080 (X-Forwarded-For appended)
                                  ▼
              ┌───────────────────────────────────────┐
              │          harbouros-api (Go)           │
              │  /usr/local/bin/harbouros-api         │
              │  Serves /api/v1/*, SSE, /healthz,     │
              │  /readyz, /metrics & SPA (/app/dist)  │
              │  Credentials held:                    │
              │   • DATABASE_URL (harbour_app)        │
              │   • DATABASE_PLATFORM_URL             │
              │     (harbour_platform)                │
              │   • DATABASE_READ_URL (optional RO)   │
              │   • 5 distinct secrets + API keys     │
              └──────────┬──────────────────┬─────────┘
                         │                  │
      tenant RLS txns    │                  │ pre-auth, session, webhook,
      (app.tenant_id)    │                  │ governance, billing, LISTEN/NOTIFY
                         ▼                  ▼
  ┌────────────────────────────────────────────────────────┐
  │                    PostgreSQL 16                       │
  │  Schemas: core, harbour, auction, ledger, sync,        │
  │           payments  (22 immutable migrations)          │
  │  Roles:   harbour_owner / postgres (migrations only)   │
  │           harbour_app (NOBYPASSRLS, FORCE RLS)         │
  │           harbour_platform (cross-tenant paths)        │
  └──────────────────────▲───────────────────▲─────────────┘
                         │                   │
       outbox/cron/      │                   │ one-shot release step
       expiry/locks      │                   │ (never on API boot)
                         │                   │
  ┌──────────────────────┴──────┐    ┌───────┴──────────────────────┐
  │   harbouros-worker (Go)     │    │  harbourctl migrate (job)    │
  │  /usr/local/bin/            │    │  /usr/local/bin/harbourctl   │
  │  harbouros-worker           │    │  Commands: migrate,          │
  │  Probe listener :8080       │    │  apply-owner-rls,            │
  │  Credentials held:          │    │  admin-bootstrap,            │
  │   • DATABASE_URL            │    │  verify-ledger, export-data  │
  │     (harbour_app)           │    │  Credentials held:           │
  │   • DATABASE_PLATFORM_URL   │    │   • Owner / postgres role    │
  │     (harbour_platform)      │    │     (release step only)      │
  └─────────────────────────────┘    └──────────────────────────────┘
```

The Node/Vite gateway (`server.ts`) is **development-only** (mounts Vite HMR, spawns local PGlite wire bridge when `DATABASE_URL` is unset, proxies `/api/*` to a local Go process, and refuses to start when `APP_ENV=production` or `NODE_ENV=production`).

---

## Dual-Pool Database Model & Exact `Pools.Platform` Call Sites

`harbouros-api` and `harbouros-worker` connect two primary pools (`backend/internal/db/db.go`):
1. **`Pools.App` (`harbour_app`)** — `LOGIN`, `NOBYPASSRLS`, `NOCREATEDB`, `NOCREATEROLE`. Every tenant query runs inside `WithTenant(...)` with transaction-local `set_config('app.tenant_id', $1, true)` (100% PgBouncer transaction-mode safe). Without `app.tenant_id`, `core.tenant_access_allowed(tenant_id)` evaluates to `false` (fail-closed, 0 rows).
2. **`Pools.Platform` (`harbour_platform`)** — Required exclusively for operations that execute outside a single tenant JWT context:
   - **Live session revocation & active-user check** on authenticated requests: `backend/internal/httpserver/server.go:987-990`, `backend/internal/modules/identity/service.go:415`
   - **Pre-auth OTP, login, refresh rotation, logout**: `backend/internal/modules/identity/service.go:57,153,249,325,380,392`
   - **First-run setup & cross-tenant platform governance/onboarding/export**: `backend/internal/modules/tenancy/setup.go:46,98`, `backend/internal/modules/tenancy/service.go:76,361,414,467,490,512,553,661,790,816`, `backend/internal/httpserver/frontend_routes.go:330,399,470,518-632,1913-2087`, `backend/internal/httpserver/frontend_helpers.go:81`
   - **Unauthenticated Razorpay & Bank Nodal webhooks**: `backend/internal/modules/payments/service.go:151,254,350`
   - **Worker outbox dispatch & cron scheduler advisory locks**: `backend/internal/modules/notifications/service.go:463,620,667`, `backend/internal/worker/scheduler.go:108-110,158-159`, `backend/cmd/harbouros-worker/main.go:44-48,76`
   - **Cross-tenant Mode A SaaS billing**: `backend/internal/modules/billing/service.go:459,514,615,639`
   - **Cross-instance PostgreSQL `LISTEN/NOTIFY` SSE fan-out**: `backend/cmd/harbouros-api/main.go:47-51`

---

## Privilege Matrix (`ledger`, `payments`, and `core` Schemas)

Legend: `S`=SELECT, `I`=INSERT, `U`=UPDATE, `D`=DELETE, `T`=TRUNCATE, `—`=none.

### Role Attributes
| Role | Superuser | `BYPASSRLS` | Table Owner (`bypassrls` mode) | Table Owner (`owner` mode) |
| :--- | :---: | :---: | :---: | :---: |
| Migration owner (`postgres` / `harbour_owner`) | Yes (self-hosted) | Yes (`010_rls_strict.sql:112`) | Yes | Before `apply-owner-rls` |
| `harbour_app` | No | **No** | No | No |
| `harbour_platform` | No | **Yes** (`bypassrls` mode) / **No** (`owner` mode) | No | **Yes** (caveat below) |

> **Important `RLS_PLATFORM_MODE=owner` Caveat (Managed Postgres — Cloud SQL / RDS / Supabase):**
> Because managed Postgres does not allow granting `BYPASSRLS` to customer roles, `harbourctl apply-owner-rls` (`backend/internal/db/db.go:302-340`) runs `ALTER TABLE ... OWNER TO harbour_platform` and `ALTER TABLE ... NO FORCE ROW LEVEL SECURITY` across all 6 schemas. In `owner` mode, `harbour_platform` **is** the table owner (including `ledger.journals` and `ledger.entries`). Append-only triggers block normal `UPDATE`/`DELETE`/`TRUNCATE`, but a PostgreSQL table owner technically has permission to disable/drop triggers or re-grant itself privileges. In self-hosted `bypassrls` mode, `harbour_platform` is **not** the table owner and cannot `UPDATE`/`DELETE`/`TRUNCATE` `ledger.journals` or `ledger.entries`.

### Table Privileges (`bypassrls` Mode After Migration `022`)
| Table | `owner` | `harbour_app` | `harbour_platform` | RLS Forced | Append-Only Triggers |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `ledger.journals` | ALL | `S, I` (U/D/T revoked) | `S, I` (U/D/T revoked) | Yes | `trg_journals_immutable`, `trg_journals_no_truncate` |
| `ledger.entries` | ALL | `S, I` (U/D/T revoked) | `S, I` (U/D/T revoked) | Yes | `trg_entries_immutable`, `trg_entries_no_truncate` |
| `ledger.accounts` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `ledger.heads` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `ledger.payout_batches` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `ledger.payout_batch_items` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `ledger.reversal_requests` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `ledger.daily_anchors` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `ledger.verifications` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `ledger.buyer_receipts` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `ledger.invoice_sequences` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `ledger.gst_documents` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `ledger.gst_document_lines` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `ledger.saas_invoices` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `payments.payment_intents` | ALL | `S, I, U` | `S, I, U, D` | Yes | — |
| `payments.webhook_events` | ALL | `S, I` | `S, I, D` | Yes | — |
| `core.schema_migrations` | ALL | `—` (revoked) | `S, I, U, D` | No (platform) | — |
| `core.otp_challenges` | ALL | `—` (revoked) | `S, I, U, D` | No (platform) | — |
| `core.refresh_tokens` | ALL | `—` (revoked) | `S, I, U, D` | No (platform) | — |
| `core.auth_rate_limits` | ALL | `—` (revoked) | `S, I, U, D` | No (platform) | — |
| `core.tenants` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `core.commission_policies` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `core.users` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `core.sessions` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `core.audit_logs` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `core.sdk_api_keys` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `core.idempotency_keys` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `core.erasure_requests` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `core.realtime_events` | ALL | `S, I` | `S, I, D` | Yes | — |
| `core.notification_templates` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |
| `core.saas_subscriptions` | ALL | `S, I, U, D` | `S, I, U, D` | Yes | — |

---

## Security & Operational Controls
- **Fail-Closed Startup (`backend/internal/config/config.go`):** Production requires `APP_ENV=production`, distinct `DATABASE_URL` and `DATABASE_PLATFORM_URL`, five distinct high-entropy secrets (`>= 32` bytes, no placeholders, `>= 8` unique chars, max char run `< 8`), allowlisted providers, live Razorpay key (rejects `rzp_test_*`), MSG91 DLT template IDs, `DEMO_MODE=false`, and `OTP_DEV_ECHO=false`.
- **Trusted Proxy Model (`TRUST_PROXY`):** Default `0` ignores `X-Forwarded-For` and uses `RemoteAddr`. Setting `TRUST_PROXY=N` selects the `N`th valid IP from the right of `X-Forwarded-For` (falling back to `RemoteAddr` on missing/malformed entries), preventing leftmost-header spoofing.
- **HTTP Security Headers (`backend/internal/httpserver/server.go:170-183`):** Every response (SPA shell and API) emits `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`, `Cross-Origin-Resource-Policy: same-origin`, and strict `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'self';` — zero `'unsafe-inline'`, zero `'unsafe-eval'`). `Strict-Transport-Security` is emitted in `production` only.
- **Graceful Shutdown:** `harbouros-api` traps `SIGINT`/`SIGTERM`, closes open SSE streams, and drains HTTP with a 10s timeout. `harbouros-worker` waits for in-flight jobs and shuts down its probe listener with a 5s timeout.
