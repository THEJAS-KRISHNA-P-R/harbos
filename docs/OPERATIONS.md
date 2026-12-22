# HarbourOS Production Operations Guide (`docs/OPERATIONS.md`)

Everything an on-call operator needs to run, monitor, rotate, back up, and recover HarbourOS v1.0.

---

## 1. Health & Readiness Endpoints
- `GET /healthz` (`PUBLIC`): Process liveness check (`{"status":"ok","service":"harbouros-go-api"}`).
- `GET /readyz` (`PUBLIC`): Checks PostgreSQL reachability on `Pools.App` (2s timeout). Returns `503` if database is unreachable.
- `harbourctl healthcheck`: Container health probe invoking `http://127.0.0.1:$PORT/readyz`.

## 2. Metrics & Alerts (Verbatim from `deploy/prometheus-alerts.yaml`)

Scrape target: `GET /api/v1/metrics` with `Accept: text/plain` (requires authenticated `HARBOUR_ADMIN` or `SUPER_ADMIN` Bearer token; for `SUPER_ADMIN`, requires `DATA_READ` grant for tenant-scoped metrics).

| Alert Name | Severity | Service | Expression / Trigger | First Action |
| :--- | :--- | :--- | :--- | :--- |
| `HarbourOSLedgerVerifyFailed` | `critical` | `harbouros-api` | `harbouros_ledger_verify_ok == 0` (`for: 0m`) | Halt payout CSV releases immediately; run `harbourctl verify-ledger --all-tenants --require-anchor`. |
| `HarbourOSLedgerAnchorMissing` | `critical` | `harbouros-anchor` | `(time() - harbouros_ledger_last_anchor_timestamp_seconds) > 7200` (`for: 5m`) | Inspect hourly `harbouros-anchor` job and retention-locked bucket sink. |
| `HarbourOSLedgerAnchorVerifyFailed` | `critical` | `harbouros-verify` | `harbouros_ledger_anchor_verify_ok == 0` (`for: 0m`) | Treat DB as potentially tampered; halt payouts and escalate incident. |
| `HarbourOSOutboxPendingAgeHigh` | `warning` | `harbouros-worker` | `harbouros_outbox_pending_max_age_seconds > 120` (`for: 5m`) | Check `harbouros-worker` health and MSG91 / WhatsApp provider latency. |
| `HarbourOSOutboxDeadLetterDetected` | `warning` | `harbouros-worker` | `harbouros_outbox_dead_letter_count > 0 or increase(harbouros_outbox_dead_letter_total[15m]) > 0` (`for: 1m`) | Inspect DLT template mappings (`notification_templates`) and requeue failed events. |
| `HarbourOSHttp5xxRateHigh` | `critical` | `harbouros-api` | `rate(harbouros_http_5xx_total[5m]) / clamp_min(rate(harbouros_http_requests_total[5m]), 0.001) > 0.01 and increase(harbouros_http_5xx_total[5m]) >= 3` (`for: 2m`) | Check API structured logs, DB pool health, and recent deploys. |
| `HarbourOSSseClientsSurge` | `warning` | `harbouros-api` | `sum by (tenant_id) (harbouros_sse_clients_connected) > 250` (`for: 5m`) | Verify Cloud Run/K8s instance scaling and `timeoutSeconds=3600`. |
| `HarbourOSDbPoolSaturationHigh` | `critical` | `db-pg-pool` | `harbouros_db_pool_saturation_ratio > 0.85 or harbouros_db_pool_waiting_clients > 5` (`for: 3m`) | Check PgBouncer transaction pool sizing and long-running transactions. |

## 3. Anchoring & Verification Schedule
- **Hourly Anchor Job:** `harbourctl anchor-ledger --bucket "$ANCHOR_BUCKET_URL"` signs each tenant's SHA-256 ledger head with `ANCHOR_ED25519_PRIVATE_KEY` and writes to an object-lock/retention-locked bucket (+ optional webhook).
- **Nightly Verify Job:** `harbourctl verify-ledger --all-tenants --require-anchor --public-key "$ANCHOR_ED25519_PUBLIC_KEY" --anchor-bucket "$ANCHOR_BUCKET_URL"`.
- **Tamper Detection Window:** Up to **1 hour** between anchor runs (plus up to **24 hours** before nightly cross-check fails if an attacker bypasses hourly alerting).

## 4. Backup, PITR & Restore Procedure
*(Managed Postgres provider pending `OPEN-14`.)*
1. Enable continuous WAL archiving & **Point-In-Time Recovery (PITR)** on PostgreSQL 16 (minimum 35-day retention; long-term statutory snapshots per `OPEN-12`).
2. Keep `harbour_owner`, `harbour_platform`, and `harbour_app` role credentials separated per `docs/DB.md`.
3. **Monthly Restore Drill (`UNVERIFIED` until `OPEN-14` provisioned):**
   - Restore latest snapshot to an isolated staging database.
   - Run `harbourctl verify-ledger --all-tenants --require-anchor` against restored DB.
   - Confirm row counts across `ledger.journals`, `ledger.entries`, and `auction.sale_allocations` match last anchor manifest.

## 5. Secret & Anchor Key Rotation
| Secret | How to Rotate | Downtime / Notes |
| :--- | :--- | :--- |
| `JWT_SECRET` | Replace secret and restart API instances | Invalidates active access JWTs; users re-refresh/re-OTP cleanly. |
| `QR_SIGNING_SECRET` | Rotate in secret manager & redeploy API | Existing printed QR lot stickers signed with old secret fail HMAC check — coordinate rotation outside active auction hours. |
| `APP_ENCRYPTION_KEY` | Re-encrypt `harbour.beneficiary_bank_accounts` ciphertext offline before swapping key | **Do not** swap in-place without migrating encrypted rows (`UNVERIFIED` automated re-key CLI not in v1.0). |
| `ANCHOR_ED25519_PRIVATE_KEY` / `PUBLIC_KEY` | Generate new Ed25519 keypair with new `ANCHOR_KEY_ID`, publish old public key in verifier archive so historical anchors remain verifiable, switch signer job. | Zero downtime; preserve historical public keys indefinitely. |
| DB passwords (`harbour_app`, `harbour_platform`, `harbour_owner`) | Update role password in PG16, update secret manager, roll API/worker (never store `harbour_owner` on API/worker). | Separate owner migration job from runtime pools. |

## 6. Six First-30-Minute Incident Runbooks

### Runbook 1 — `HarbourOSLedgerVerifyFailed` / `HarbourOSLedgerAnchorVerifyFailed`
1. **0–5 min:** Freeze all bank payout file uploads/releases across affected harbours. Notify HMS admin.
2. **5–15 min:** Run `harbourctl verify-ledger --all-tenants --require-anchor` from a clean ops host and capture JSON output (record exact `entry_seq`, `head_hash`, and `anchor_reason`).
3. **15–30 min:** Compare DB head against last immutable object in `$ANCHOR_BUCKET_URL`. Preserve DB snapshot & audit logs for forensics before any restoration. Never disable append-only triggers or mutate `ledger.*`.

### Runbook 2 — `HarbourOSLedgerAnchorMissing` (>2h stale)
1. **0–5 min:** Check `harbouros-anchor` job exit code and logs.
2. **5–15 min:** Verify `ANCHOR_ED25519_PRIVATE_KEY`, `ANCHOR_BUCKET_URL`, and `ANCHOR_SINK_AUTH_TOKEN` reachability.
3. **15–30 min:** Manually trigger one run of `harbourctl anchor-ledger`. If bucket retention policy or credentials changed, restore write-only sink permission (never delete existing objects).

### Runbook 3 — `HarbourOSHttp5xxRateHigh` (>1% 5xx)
1. **0–5 min:** Check `/readyz` and recent deployment SHA / rollback window.
2. **5–15 min:** Filter structured JSON logs by `status>=500` and `requestId` (note: logs omit phone/OTP/bank PII). Check DB connectivity and `HarbourOSDbPoolSaturationHigh`.
3. **15–30 min:** If correlated with a release, roll back container image immediately. If DB-bound, inspect `pg_stat_activity` for blocked locks (`lock_timeout` defaults to 3000 ms).

### Runbook 4 — `HarbourOSDbPoolSaturationHigh` (>85% or >5 waiting)
1. **0–5 min:** Check active connections & wait count on PgBouncer and PostgreSQL (`pg_stat_activity`).
2. **5–15 min:** Confirm `DATABASE_URL` uses `pool_mode=transaction` safe settings and `DATABASE_PLATFORM_URL` is direct (not behind transaction PgBouncer). Identify idle-in-transaction or slow queries.
3. **15–30 min:** Scale API replicas cautiously only if Postgres CPU/RAM permits; cancel runaway read queries rather than raising `max_connections` blindly.

### Runbook 5 — `HarbourOSOutboxPendingAgeHigh` / `DeadLetterDetected`
1. **0–5 min:** Confirm `harbouros-worker` process is running and holds advisory lock without crash-looping.
2. **5–15 min:** Inspect `sync.outbox_events` error reason (DLT template mismatch, provider 429/5xx, expired API key). Check SMS daily quota (`core.sms_daily_overrides`).
3. **15–30 min:** Fix upstream template/credential issue, then requeue dead-lettered events via Harbour Admin (`POST /api/v1/notifications/outbox/{eventId}/requeue`).

### Runbook 6 — Suspected Compromised `SUPER_ADMIN` or `harbour_platform` Credential
1. **0–5 min:** Immediately revoke operator sessions (`UPDATE core.users SET sessions_revoked_at = now()` via `harbour_owner` or admin), revoke any `ACTIVE` rows in `core.access_grants`, and rotate `JWT_SECRET`.
2. **5–15 min:** Review `core.audit_logs` where `actor_role = 'SUPER_ADMIN'` or `grant_id IS NOT NULL` across all tenants. Run `harbourctl verify-ledger --all-tenants --require-anchor`.
3. **15–30 min:** If `harbour_platform` DB credential leaked, rotate its password immediately, verify `harbour_platform` still owns zero objects and cannot modify `ledger.journals`/`ledger.entries`, and run payment-to-ledger reconciliation (`GET /api/v1/payments/reconciliation`). Notify affected Harbour Admins.
