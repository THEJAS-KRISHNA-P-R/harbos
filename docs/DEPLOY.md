# Deploying HarbourOS on a Clean VM

This guide deploys HarbourOS as a **distroless Go binary** (`harbouros-api` + `harbouros-worker` + one-shot `harbourctl migrate` job) with **PostgreSQL 16** and a TLS-terminating reverse proxy.

## Prerequisites
- Linux VM (x86_64 or arm64) with Docker Engine + Docker Compose v2 (`docker compose version`)
- `openssl` for generating cryptographic secrets
- A domain pointing to the VM (for TLS via Caddy, Nginx, or Traefik)
- Live credentials for:
  - **MSG91** (`MSG91_AUTH_KEY`, `MSG91_OTP_TEMPLATE_ID`, `MSG91_LOT_SOLD_TEMPLATE_ID`, `MSG91_PAYOUT_READY_TEMPLATE_ID`)
  - **Razorpay** (`RAZORPAY_KEY_ID` starting with `rzp_live_`, `RAZORPAY_KEY_SECRET`)

## 1. Clone & Prepare Environment File
```bash
git clone <your-repo-url> harbouros
cd harbouros
cp .env.example .env
```

Generate 5 **distinct** high-entropy secrets (never reuse values across variables):
```bash
echo "JWT_ACCESS_SECRET=$(openssl rand -hex 32)"
echo "QR_HMAC_SECRET=$(openssl rand -hex 32)"
echo "PAYMENTS_WEBHOOK_SECRET=$(openssl rand -hex 32)"
echo "BANK_NODAL_WEBHOOK_SECRET=$(openssl rand -hex 32)"
echo "APP_ENCRYPTION_KEY=$(openssl rand -hex 32)"
```

Populate `.env` with:
- `POSTGRES_USER=harbour_owner`
- `POSTGRES_PASSWORD=<strong-random-owner-password>`
- `POSTGRES_DB=harbouros`
- `DATABASE_MIGRATE_URL=postgres://harbour_owner:<owner-pw>@postgres:5432/harbouros?sslmode=disable`
- `DATABASE_URL=postgres://harbour_app:<app-pw>@postgres:5432/harbouros?sslmode=disable`
- `DATABASE_PLATFORM_URL=postgres://harbour_platform:<platform-pw>@postgres:5432/harbouros?sslmode=disable`
- `RLS_PLATFORM_MODE=bypassrls` (use `owner` only for managed Postgres such as Cloud SQL/RDS/Supabase)
- `APP_ENV=production`
- `PORT=8080`
- `STATIC_DIR=/app/dist`
- `TRUST_PROXY=1` (exact number of reverse proxy hops in front of `harbouros-api`; use `0` if exposed directly)
- All 5 secrets generated above
- `PAYMENTS_PROVIDER=razorpay`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`
- `SMS_PROVIDER=msg91`, `MSG91_AUTH_KEY`, `MSG91_SENDER_ID=HARBOS`, and all 3 DLT template IDs
- `DEMO_MODE=false`, `OTP_DEV_ECHO=false`

## 2. Build the Distroless Image
```bash
docker compose -f docker-compose.prod.example.yml build
```

(Optional, recommended) Pin the runtime distroless base image digest in `Dockerfile` using:
```bash
docker buildx imagetools inspect gcr.io/distroless/static-debian12:nonroot
```

## 3. Start PostgreSQL & Run One-Shot Migrations
```bash
docker compose -f docker-compose.prod.example.yml up -d postgres
docker compose -f docker-compose.prod.example.yml --profile ops run --rm migrate
```

Set passwords for the two runtime roles created by the migrations (matching `.env`):
```bash
docker compose -f docker-compose.prod.example.yml exec postgres \
  psql -U harbour_owner -d harbouros -v ON_ERROR_STOP=1 \
  -c "ALTER ROLE harbour_app WITH PASSWORD '<app-pw>';" \
  -c "ALTER ROLE harbour_platform WITH PASSWORD '<platform-pw>';"
```

Migration `023` automatically enforces `harbour_owner` ownership, `FORCE ROW LEVEL SECURITY`, and explicit `TO harbour_platform` policies (see `docs/DB.md`). **`harbourctl apply-owner-rls` has been removed** and refuses to run. For managed Postgres (Cloud SQL/RDS) prerequisite grants before running migration `023`, follow `docs/DB.md` Section 3.

**Worker rollout (`UNSOLD_SWEEP_DRY_RUN`):** `harbouros-worker` ships with `UNSOLD_SWEEP_DRY_RUN=true`. After deploying, inspect `unsold_sweep_dry_run` log entries for at least one IST business-day rollover to verify the matched `OPEN_FOR_AUCTION` / `PARTIALLY_SOLD` counts before setting `UNSOLD_SWEEP_DRY_RUN=false`.

## 4. Verify Refuse-to-Boot Controls (Optional Sanity Check)
```bash
# Missing secrets must exit non-zero
docker run --rm -e APP_ENV=production "$(docker compose -f docker-compose.prod.example.yml images -q harbouros-api)"
```

## 5. Start API & Worker
```bash
docker compose -f docker-compose.prod.example.yml up -d harbouros-api harbouros-worker
docker compose -f docker-compose.prod.example.yml ps
```

`harbouros-api` binds to `127.0.0.1:8080` only. Check readiness:
```bash
curl -sf http://127.0.0.1:8080/healthz
curl -sf http://127.0.0.1:8080/readyz
curl -sI http://127.0.0.1:8080/
```
Confirm the response headers include `Content-Security-Policy` (with `frame-ancestors 'none'`), `Permissions-Policy`, `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy`.

## 6. Bootstrap the First `SUPER_ADMIN`
```bash
docker compose -f docker-compose.prod.example.yml --profile ops run --rm \
  --entrypoint /usr/local/bin/harbourctl migrate \
  admin-bootstrap --phone "+91XXXXXXXXXX" --name "Harbour Admin"
```

## 7. Configure TLS Reverse Proxy (Example: Caddy)
```caddyfile
harbour.example.gov.in {
  reverse_proxy 127.0.0.1:8080
}
```
Match `TRUST_PROXY=1` in `.env` for a single proxy hop (e.g., Caddy directly in front of `harbouros-api`), or `TRUST_PROXY=2` if behind a CDN + Caddy.

## 8. Scheduled Ledger Anchoring & Verification (Cloud Run Jobs & Compose)

Mount **`ANCHOR_ED25519_PRIVATE_KEY`** ONLY on the `anchor-ledger` job (never on the DB host, API, or worker). `verify-ledger` uses only **`ANCHOR_ED25519_PUBLIC_KEY`**.

**Google Cloud Run Jobs + Cloud Scheduler:**
- Migration job (`deploy/cloud-run-job-migrate.yaml`): ONLY workload holding `harbouros-database-owner-url` (`harbour_owner`).
- Hourly anchor (`deploy/cloud-run-job-anchor.yaml`): Trigger via Cloud Scheduler at `0 * * * *` (UTC). Writes signed JSON objects to the retention-locked bucket (`ANCHOR_BUCKET_URL`) first, then appends to `ledger.anchor_events`.
- Nightly verifier (`deploy/cloud-run-job-verify.yaml`): Trigger via Cloud Scheduler at `30 20 * * *` (UTC / `02:00 IST`). Runs `harbourctl verify-ledger --all-tenants --require-anchor`.

**Docker Compose equivalents (self-hosted):**
```bash
# Hourly via cron / systemd timer
docker compose -f docker-compose.prod.example.yml --profile ops run --rm anchor-ledger

# Nightly via cron / systemd timer
docker compose -f docker-compose.prod.example.yml --profile ops run --rm verify-ledger
```

**Rollback:** Migrations are forward-only and immutable. To roll back the application binary, redeploy the previous image tag and restart `harbouros-api` and `harbouros-worker`. Never edit applied migrations or truncate `ledger.journals`, `ledger.entries`, or `ledger.anchor_events`. See `docs/DB.md` for full pre-flight SQL, PITR settings, and restore procedure.

