# HarbourOS Database Security & Hardening Architecture (`docs/DB.md`)

This document describes the database-layer security model enforced by migrations `023`–`026`, the role privilege matrix, the compromised-platform blast radius, the owner-mode transition and rollback procedure, ledger anchoring threat model, and backup/PITR recovery steps.

---

## 1. Role Separation & Final Privilege Matrix (Migration `023`, Option 1)

HarbourOS strictly separates three PostgreSQL 16 roles:

| Role | Owns Objects? | `BYPASSRLS` | `TRIGGER` / DDL / `GRANT OPTION` | Member of `harbour_owner`? | Processes Holding Credentials |
|---|---|---|---|---|---|
| **`harbour_owner`** | **Yes** (all 6 domain schemas: `core`, `harbour`, `auction`, `ledger`, `sync`, `payments`) | No (owner bypasses only if not `FORCE RLS`; all tenant tables are **`FORCE ROW LEVEL SECURITY`**) | Yes | Self | **Migration job ONLY** (`harbourctl migrate`) |
| **`harbour_platform`** | **No (0 objects)** | **No** (`NOBYPASSRLS`) | **No** | **No** | `harbouros-api`, `harbouros-worker`, `anchor-ledger`, `verify-ledger` (`DATABASE_PLATFORM_URL`, **direct connection required**) |
| **`harbour_app`** | **No (0 objects)** | **No** (`NOBYPASSRLS`) | **No** | **No** | `harbouros-api`, `harbouros-worker`, `anchor-ledger`, `verify-ledger` (`DATABASE_URL`, PgBouncer transaction-mode safe) |

**Key guarantees (migration `023`):**
- Every tenant-scoped table has **`ENABLE ROW LEVEL SECURITY`** and **`FORCE ROW LEVEL SECURITY`**.
- `harbour_platform` has **explicit `PERMISSIVE` policies (`TO harbour_platform USING (true) WITH CHECK (true)`)** only on the tables required by audited `WithPlatform(...)` call sites.
- On `ledger.journals` and `ledger.entries`, **`UPDATE`, `DELETE`, `TRUNCATE`, and `TRIGGER` are explicitly revoked** from both `harbour_app` and `harbour_platform`, backed by append-only triggers.
- `ledger.v_journal_balance_audit` sets **`security_invoker = true`** so queries respect the caller's RLS context (`harbour_app` sees only its bound tenant).
- `core.schema_migrations` is writable only by `harbour_owner`.
- `harbourctl apply-owner-rls` is **disabled** and exits with an error directing operators to migration `023`.

### Direct-Connection Requirement for `DATABASE_PLATFORM_URL`
`worker/scheduler.go` uses session-scoped PostgreSQL advisory locks (`pg_try_advisory_lock` / `pg_advisory_unlock`). **`DATABASE_PLATFORM_URL` MUST connect directly to PostgreSQL**, never through a transaction-mode pooler (PgBouncer `pool_mode=transaction`). `db.ValidatePlatformDirectURL` fails closed if `pgbouncer=true` or `pool_mode=transaction` appears in `DATABASE_PLATFORM_URL`.

---

## 2. What a Compromised `harbour_platform` Role Can Still Do

Even with `harbour_owner` isolation, `FORCE RLS`, and revoked `UPDATE`/`DELETE`/`TRUNCATE`/`TRIGGER` on the ledger, an attacker holding `harbour_platform` credentials can still:

1. **Read cross-tenant operational and financial rows** across every table where `harbour_platform` holds a `SELECT` policy (including `ExportTenantData` tables, though password/PIN hashes and bank ciphertext are excluded at the query layer).
2. **Insert forged receipt journals** (and other append-only journals/entries via `INSERT` on `ledger.journals`/`ledger.entries` and `buyer_receipts`) for any tenant — for example, crediting a buyer balance as paid without a genuine Razorpay settlement. **Mitigation:** Reconcile `payments.payment_intents` / `payments.webhook_events` against posted `ledger.buyer_receipts` (tracked in `docs/BACKLOG.md`).
3. **Modify non-immutable workflow/control tables** where it holds `INSERT`/`UPDATE`/`DELETE` policies: `payments.payment_intents`, `payments.webhook_events`, `sync.outbox_events`, `core.tenants` (status/grace/suspension), `ledger.saas_invoices`, `core.idempotency_keys`, `core.otp_challenges`, `core.refresh_tokens`, and `core.auth_rate_limits`.
4. **Delete expired auth/idempotency rows** within its housekeeping grants.

What it **cannot** do:
- `DISABLE TRIGGER` / `DROP TRIGGER` / `ALTER TABLE` / `NO FORCE ROW LEVEL SECURITY` / `GRANT`
- `UPDATE`, `DELETE`, or `TRUNCATE` existing `ledger.journals`, `ledger.entries`, or `ledger.anchor_events`
- Modify `core.schema_migrations`
- Forge an Ed25519 external anchor (the private key is NOT on the DB host, API, or worker)

---

## 3. Transitional Upgrade & Rollback for Existing Owner-Mode Databases

### Managed Postgres Prerequisites (Cloud SQL / RDS / Supabase)
Managed PostgreSQL services restrict `SUPERUSER` and sometimes restrict `ALTER ... OWNER TO harbour_owner`:
- **Cloud SQL (PostgreSQL 16):** Create `harbour_owner` via `gcloud sql users create` (or `postgres` admin role), grant the running migration admin membership **temporarily** (`GRANT harbour_owner TO <migrator_user>;`) and `GRANT harbour_platform TO <migrator_user>;` so `REASSIGN OWNED BY harbour_platform TO harbour_owner` succeeds. Do **not** leave `harbour_platform` as a member of `harbour_owner`.
- **Amazon RDS (PostgreSQL 16):** Run as `rds_superuser` (master user) with `GRANT harbour_owner TO <master_user>; GRANT harbour_platform TO <master_user>;`.
- **Self-hosted PG16:** Run `harbourctl migrate` as `harbour_owner` (or `postgres` superuser during initial upgrade).

### Exact Upgrade Order
1. Take a full logical + snapshot backup before starting.
2. Run the **read-only pre-flight check SQL** below (especially before `024` and `025`).
3. Execute `harbourctl migrate --dir db/migrations` with `harbour_owner` (or admin with temporary membership in `harbour_owner` and `harbour_platform`) as a **one-shot job**.
4. Verify ownership, RLS, `GRANT OPTION`, and role membership with the audit SQL in `scripts/verify-all.sh` Step 7.
5. Roll `harbouros-api` and `harbouros-worker` **only using `harbour_app` and `harbour_platform` credentials** (remove any owner credential from runtime services).

### Read-Only Pre-Flight Check SQL (Before Migrations `024` & `025`)
```sql
-- 1. Unbalanced or orphan journals (must return 0 rows before 024)
SELECT j.journal_id, j.tenant_id, j.total_amount_paise,
       COUNT(e.entry_id) AS entry_count,
       COALESCE(SUM(CASE WHEN e.direction = 'D' THEN e.amount_paise ELSE 0 END), 0) AS sum_d,
       COALESCE(SUM(CASE WHEN e.direction = 'C' THEN e.amount_paise ELSE 0 END), 0) AS sum_c
FROM ledger.journals j
LEFT JOIN ledger.entries e ON e.journal_id = j.journal_id
GROUP BY j.journal_id, j.tenant_id, j.total_amount_paise
HAVING COUNT(e.entry_id) < 2
    OR COALESCE(SUM(CASE WHEN e.direction = 'D' THEN e.amount_paise ELSE 0 END), 0)
       <> COALESCE(SUM(CASE WHEN e.direction = 'C' THEN e.amount_paise ELSE 0 END), 0)
    OR COALESCE(SUM(CASE WHEN e.direction = 'D' THEN e.amount_paise ELSE 0 END), 0) <> j.total_amount_paise;

-- 2. Pipe characters in text ID columns (must return 0 rows before 024)
SELECT 'core.tenants' AS tbl, tenant_id AS id FROM core.tenants WHERE position('|' IN tenant_id) > 0
UNION ALL
SELECT 'ledger.journals', journal_id FROM ledger.journals WHERE position('|' IN journal_id) > 0
UNION ALL
SELECT 'ledger.accounts', account_id FROM ledger.accounts WHERE position('|' IN account_id) > 0;

-- 3. Duplicate hash-chain links (must return 0 rows before 024)
SELECT tenant_id, prev_row_hash, COUNT(*) FROM ledger.entries
GROUP BY tenant_id, prev_row_hash HAVING COUNT(*) > 1;
SELECT tenant_id, row_hash, COUNT(*) FROM ledger.entries
GROUP BY tenant_id, row_hash HAVING COUNT(*) > 1;

-- 4. Orphan sale_allocations missing a matching tenant session (must return 0 rows before 025)
SELECT a.allocation_id, a.tenant_id, a.session_id
FROM auction.sale_allocations a
LEFT JOIN auction.sessions s ON s.tenant_id = a.tenant_id AND s.session_id = a.session_id
WHERE s.session_id IS NULL;
```

### Rollback Plan
Migrations are forward-only and immutable in `core.schema_migrations`.
- If `023` fails mid-transaction on a managed Postgres ownership restriction, PostgreSQL rolls back the entire `023` transaction atomically (no partial ownership split). Fix the role membership grant and re-run `harbourctl migrate`.
- If `024`/`025` aborts on the pre-flight violation gate, no DDL changes are committed; inspect the offending rows using the read-only SQL above, resolve them via compensating entries or data repair, and re-run.
- To roll back the **application** after `023`–`026`, redeploy the prior container image tag (note: callers of `POST /api/v1/lots/{lotId}/allocate` must continue sending `fencingToken > 0`).

---

## 4. External Ledger Anchoring Threat Model (Migration `026`, Task H)

### Why Ed25519 Over HMAC
HarbourOS uses **Ed25519 asymmetric signatures** (`harbourctl anchor-ledger`) rather than shared-secret HMAC so that signing authority and verification authority are strictly separated:
- **`ANCHOR_ED25519_PRIVATE_KEY`** lives in Secret Manager and is mounted **only** on the hourly `harbouros-anchor` Cloud Run Job (never on the PostgreSQL host, API, or worker).
- **`ANCHOR_ED25519_PUBLIC_KEY`** is safe to distribute to `harbouros-verify`, external auditors, and monitoring jobs.

### Tamper Window & Attacker Blast Radius
- **Remaining tamper window:** **Up to 1 hour** between hourly `harbourctl anchor-ledger` runs (entries written since the last published anchor have not yet been committed to the external sink).
- **DB-only attacker (even superuser/owner):** Can rewrite recent unanchored rows inside the ≤1-hour window, or truncate/rewrite historical ledger entries locally — **but CANNOT alter previously written anchor objects in the retention-locked bucket or forge valid Ed25519 signatures**. Nightly `harbourctl verify-ledger --all-tenants --require-anchor` detects the mismatch and alerts (`HarbourOSLedgerAnchorVerifyFailed`).
- **DB + external sink attacker (without private key):** Can delete/corrupt bucket objects only if object-lock retention is misconfigured, **still cannot forge valid Ed25519 signatures** for rewritten history.
- **DB + private key + sink attacker:** Full compromise; requires rotating the Ed25519 key (`ANCHOR_KEY_ID`) and auditing out-of-band webhook/auditor copies.
- **Self-hosted Compose:** The `anchors` volume in `docker-compose*.yml` uses `O_EXCL` write-once file creation, which protects against accidental overwrite, **but** a root host compromise can still modify local disk; copy anchors off-host (object-lock bucket or webhook) for strong tamper evidence.

---

## 5. Backup, PITR Settings & Restore Procedure

Recommended production PostgreSQL 16 backup/PITR settings:
- **Managed Postgres (Cloud SQL / RDS):** Automated daily snapshots (retain ≥ 35 days, longer per statutory retention policy), **Point-in-Time Recovery (PITR) enabled** with transaction log retention ≥ 7 days (35 days recommended for clearing ledgers), cross-region backup copy enabled.
- **Self-hosted PG16:** Continuous WAL archiving (`archive_mode = on`) to an encrypted, versioned, retention-locked bucket (e.g., via `pgBackRest` or `wal-g`) plus daily physical base backups.

### Restore Procedure (Drill Status: **`UNVERIFIED`**)
1. Provision a fresh isolated PostgreSQL 16 instance (never restore directly over the live primary during investigation).
2. Restore the base backup and replay WAL to the target timestamp/LSN immediately before the incident.
3. Run the ownership/RLS audit SQL from `scripts/verify-all.sh` Step 7.
4. Run `harbourctl verify-ledger --all-tenants --require-anchor` against the restored database using the production **`ANCHOR_ED25519_PUBLIC_KEY`** and **`ANCHOR_BUCKET_URL`**.
5. Reconcile any transactions occurring after the last anchor (the ≤1-hour window) against bank/Razorpay settlement statements before cutover.

> **Status: `UNVERIFIED`.** No live restore drill or `EXPLAIN (ANALYZE, BUFFERS)` query plan check has been executed in this sandbox. Schedule and record a quarterly restore drill on staging before go-live.
