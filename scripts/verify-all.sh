#!/usr/bin/env bash
set -euo pipefail

# HarbourOS Full Verification Script
# Run on a machine with git, go 1.24+, node 22+, docker, and psql/postgres 16.

PG_CONTAINER="harbouros-verify-pg"
APP_CONTAINER="harbouros-verify-api"
PG_PASS="verify_owner_pw_2026"
APP_PASS="verify_app_pw_2026"
PLAT_PASS="verify_plat_pw_2026"
PG_PORT="55432"
API_PORT="18088"
IMAGE_TAG="harbouros:verify"

cleanup() {
  docker rm -f "${APP_CONTAINER}" >/dev/null 2>&1 || true
  docker rm -f "${PG_CONTAINER}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "=== 1. Tooling checks ==="
for bin in git go node npm docker openssl curl; do
  command -v "${bin}" >/dev/null || { echo "MISSING REQUIRED TOOL: ${bin}"; exit 1; }
done
git status --short || true
echo "Distroless base digest inspection:"
docker buildx imagetools inspect gcr.io/distroless/static-debian12:nonroot | grep -E 'Name:|Digest:' || true

echo "=== 2. Node audit, lockfile, migrations, typecheck, i18n, boundaries, contrast, unit tests ==="
npm audit --omit=dev --audit-level=high
npm run check:lockfile
npm run check:actions
npm run check:migrations
npm run lint
npm run check:i18n
npm run check:boundaries
npm run check:contrast
npx tsx --test tests/unit/*.test.ts

echo "=== 3. Go vet, build, race tests, coverage floors, govulncheck, golangci-lint ==="
go -C backend vet ./...
go -C backend build ./...
go -C backend test -p 1 -race -count=1 ./...
go -C backend test -count=1 ./internal/rbac -run TestAuthzDocsDrift

# Coverage floors: >=90% on pure money/GST/trip-settlement domain packages.
# Service packages ratchet note: enforce >=70% once DB-backed tests run, or ratchet current - 2%.
for pkg in ./internal/domain/money ./internal/domain/gst ./internal/domain/tripsettlement; do
  COV="$(go -C backend test -cover "${pkg}" | awk '/coverage:/ {for(i=1;i<=NF;i++) if($i ~ /%$/){gsub(/%/,"",$i); print $i; exit}}')"
  echo "Coverage ${pkg}: ${COV}%"
  awk -v c="${COV:-0}" 'BEGIN { if (c + 0 < 90.0) { print "FAIL: coverage below 90% floor"; exit 1 } }'
done

go -C backend run golang.org/x/vuln/cmd/govulncheck@v1.1.4 ./...
go -C backend run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.1.6 run ./...

echo "=== 4. Full npm run check (includes build + budget + check:deploy) ==="
npm run check

echo "=== 5. Build production distroless Docker image from scratch ==="
docker build --no-cache -t "${IMAGE_TAG}" .
IMG_USER="$(docker image inspect -f '{{.Config.User}}' "${IMAGE_TAG}")"
echo "Container Config.User = ${IMG_USER}"
if [ -z "${IMG_USER}" ] || [ "${IMG_USER}" = "0" ] || [ "${IMG_USER}" = "root" ] || [ "${IMG_USER}" = "0:0" ]; then
  echo "FAIL: container must run as non-root"
  exit 1
fi

echo "=== 6. Start PostgreSQL 16 and run one-shot harbourctl migrate (N-1 upgrade + fresh) ==="
docker run -d --name "${PG_CONTAINER}" \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD="${PG_PASS}" \
  -e POSTGRES_DB=harbouros_verify \
  -p "127.0.0.1:${PG_PORT}:5432" \
  postgres:16-alpine

for _ in $(seq 1 30); do
  if docker exec "${PG_CONTAINER}" pg_isready -U postgres -d harbouros_verify >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

OWNER_URL="postgresql://postgres:${PG_PASS}@127.0.0.1:${PG_PORT}/harbouros_verify?sslmode=disable"
APP_URL="postgresql://harbour_app:${APP_PASS}@127.0.0.1:${PG_PORT}/harbouros_verify?sslmode=disable"
PLAT_URL="postgresql://harbour_platform:${PLAT_PASS}@127.0.0.1:${PG_PORT}/harbouros_verify?sslmode=disable"

docker run --rm --network host \
  --entrypoint /usr/local/bin/harbourctl \
  -e APP_ENV=development \
  -e DATABASE_URL="${OWNER_URL}" \
  -e DATABASE_PLATFORM_URL="${OWNER_URL}" \
  "${IMAGE_TAG}" migrate --dir /app/db/migrations

docker exec "${PG_CONTAINER}" psql -U postgres -d harbouros_verify -v ON_ERROR_STOP=1 \
  -c "ALTER ROLE harbour_app WITH PASSWORD '${APP_PASS}';" \
  -c "ALTER ROLE harbour_platform WITH PASSWORD '${PLAT_PASS}';"

echo "=== 7. Verify 023 ownership/RLS/membership/GRANT OPTION matrix & 024 pre-flight SQL ==="
docker exec "${PG_CONTAINER}" psql -U postgres -d harbouros_verify -v ON_ERROR_STOP=1 -c "\du harbour_*" -c "
SELECT 'owned_by_platform_tables' AS check, COUNT(*) FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('core','harbour','auction','ledger','sync','payments') AND pg_get_userbyid(c.relowner) = 'harbour_platform'
UNION ALL
SELECT 'owned_by_platform_funcs', COUNT(*) FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('core','harbour','auction','ledger','sync','payments') AND pg_get_userbyid(p.proowner) = 'harbour_platform'
UNION ALL
SELECT 'platform_grant_option', COUNT(*) FROM information_schema.table_privileges
  WHERE grantee = 'harbour_platform' AND is_grantable = 'YES'
UNION ALL
SELECT 'platform_member_of_owner', CASE WHEN pg_has_role('harbour_platform','harbour_owner','MEMBER') THEN 1 ELSE 0 END;
" -c "
SELECT table_schema, table_name,
  has_table_privilege('harbour_app', table_schema||'.'||table_name, 'SELECT') AS app_sel,
  has_table_privilege('harbour_app', table_schema||'.'||table_name, 'UPDATE') AS app_upd,
  has_table_privilege('harbour_app', table_schema||'.'||table_name, 'DELETE') AS app_del,
  has_table_privilege('harbour_app', table_schema||'.'||table_name, 'TRUNCATE') AS app_trunc,
  has_table_privilege('harbour_platform', table_schema||'.'||table_name, 'SELECT') AS plat_sel,
  has_table_privilege('harbour_platform', table_schema||'.'||table_name, 'UPDATE') AS plat_upd,
  has_table_privilege('harbour_platform', table_schema||'.'||table_name, 'DELETE') AS plat_del,
  has_table_privilege('harbour_platform', table_schema||'.'||table_name, 'TRUNCATE') AS plat_trunc
FROM information_schema.tables
WHERE table_schema IN ('ledger', 'payments', 'core') AND table_type = 'BASE TABLE'
ORDER BY table_schema, table_name;
" -c "
SELECT j.journal_id, j.tenant_id FROM ledger.journals j
LEFT JOIN ledger.entries e ON e.journal_id = j.journal_id
GROUP BY j.journal_id, j.tenant_id, j.total_amount_paise
HAVING COUNT(e.entry_id) < 2
    OR COALESCE(SUM(CASE WHEN e.direction='D' THEN e.amount_paise ELSE 0 END),0)
       <> COALESCE(SUM(CASE WHEN e.direction='C' THEN e.amount_paise ELSE 0 END),0)
    OR COALESCE(SUM(CASE WHEN e.direction='D' THEN e.amount_paise ELSE 0 END),0) <> j.total_amount_paise;
"

echo "=== 8. Refuse-to-boot negative tests & apply-owner-rls removal ==="
if docker run --rm --entrypoint /usr/local/bin/harbourctl \
  -e APP_ENV=development -e DATABASE_URL="${OWNER_URL}" -e DATABASE_PLATFORM_URL="${OWNER_URL}" \
  "${IMAGE_TAG}" apply-owner-rls >/dev/null 2>&1; then
  echo "FAIL: apply-owner-rls must refuse to execute post-migration 023"
  exit 1
fi
echo "PASS: apply-owner-rls refused"

S1="$(openssl rand -hex 32)"
S2="$(openssl rand -hex 32)"
S3="$(openssl rand -hex 32)"
S4="$(openssl rand -hex 32)"
S5="$(openssl rand -hex 32)"

assert_refused() {
  local label="$1"
  shift
  if docker run --rm "$@" "${IMAGE_TAG}" >/dev/null 2>&1; then
    echo "FAIL: expected refuse-to-boot for ${label}"
    exit 1
  fi
  echo "PASS: refused to boot -> ${label}"
}

assert_refused "missing secrets" -e APP_ENV=production
assert_refused "repeated-char secret" \
  -e APP_ENV=production -e DATABASE_URL="${APP_URL}" -e DATABASE_PLATFORM_URL="${PLAT_URL}" \
  -e JWT_ACCESS_SECRET="$(printf 'a%.0s' {1..40})" -e QR_HMAC_SECRET="${S2}" \
  -e PAYMENTS_WEBHOOK_SECRET="${S3}" -e BANK_NODAL_WEBHOOK_SECRET="${S4}" -e APP_ENCRYPTION_KEY="${S5}" \
  -e PAYMENTS_PROVIDER=razorpay -e RAZORPAY_KEY_ID=rzp_live_123456 -e RAZORPAY_KEY_SECRET=rzp_sec_123456 \
  -e SMS_PROVIDER=msg91 -e MSG91_AUTH_KEY=k -e MSG91_OTP_TEMPLATE_ID=1 -e MSG91_LOT_SOLD_TEMPLATE_ID=2 -e MSG91_PAYOUT_READY_TEMPLATE_ID=3
assert_refused "rzp_test_ key in prod" \
  -e APP_ENV=production -e DATABASE_URL="${APP_URL}" -e DATABASE_PLATFORM_URL="${PLAT_URL}" \
  -e JWT_ACCESS_SECRET="${S1}" -e QR_HMAC_SECRET="${S2}" \
  -e PAYMENTS_WEBHOOK_SECRET="${S3}" -e BANK_NODAL_WEBHOOK_SECRET="${S4}" -e APP_ENCRYPTION_KEY="${S5}" \
  -e PAYMENTS_PROVIDER=razorpay -e RAZORPAY_KEY_ID=rzp_test_123456 -e RAZORPAY_KEY_SECRET=rzp_sec_123456 \
  -e SMS_PROVIDER=msg91 -e MSG91_AUTH_KEY=k -e MSG91_OTP_TEMPLATE_ID=1 -e MSG91_LOT_SOLD_TEMPLATE_ID=2 -e MSG91_PAYOUT_READY_TEMPLATE_ID=3
assert_refused "same app and platform DB URL" \
  -e APP_ENV=production -e DATABASE_URL="${APP_URL}" -e DATABASE_PLATFORM_URL="${APP_URL}" \
  -e JWT_ACCESS_SECRET="${S1}" -e QR_HMAC_SECRET="${S2}" \
  -e PAYMENTS_WEBHOOK_SECRET="${S3}" -e BANK_NODAL_WEBHOOK_SECRET="${S4}" -e APP_ENCRYPTION_KEY="${S5}" \
  -e PAYMENTS_PROVIDER=razorpay -e RAZORPAY_KEY_ID=rzp_live_123456 -e RAZORPAY_KEY_SECRET=rzp_sec_123456 \
  -e SMS_PROVIDER=msg91 -e MSG91_AUTH_KEY=k -e MSG91_OTP_TEMPLATE_ID=1 -e MSG91_LOT_SOLD_TEMPLATE_ID=2 -e MSG91_PAYOUT_READY_TEMPLATE_ID=3

echo "=== 9. Happy-path production boot & header assertions ==="
docker run -d --name "${APP_CONTAINER}" --network host \
  -e APP_ENV=production \
  -e PORT="${API_PORT}" \
  -e STATIC_DIR=/app/dist \
  -e TRUST_PROXY=0 \
  -e DATABASE_URL="${APP_URL}" \
  -e DATABASE_PLATFORM_URL="${PLAT_URL}" \
  -e JWT_ACCESS_SECRET="${S1}" \
  -e QR_HMAC_SECRET="${S2}" \
  -e PAYMENTS_WEBHOOK_SECRET="${S3}" \
  -e BANK_NODAL_WEBHOOK_SECRET="${S4}" \
  -e APP_ENCRYPTION_KEY="${S5}" \
  -e PAYMENTS_PROVIDER=razorpay \
  -e RAZORPAY_KEY_ID=rzp_live_verify_only \
  -e RAZORPAY_KEY_SECRET=rzp_secret_verify_only \
  -e SMS_PROVIDER=msg91 \
  -e MSG91_AUTH_KEY=msg91_verify_only \
  -e MSG91_SENDER_ID=HARBOS \
  -e MSG91_OTP_TEMPLATE_ID=tpl_otp_verify \
  -e MSG91_LOT_SOLD_TEMPLATE_ID=tpl_sold_verify \
  -e MSG91_PAYOUT_READY_TEMPLATE_ID=tpl_pay_verify \
  "${IMAGE_TAG}"

READY=0
for _ in $(seq 1 30); do
  if docker exec "${APP_CONTAINER}" /usr/local/bin/harbourctl healthcheck >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 1
done
[ "${READY}" -eq 1 ] || { docker logs "${APP_CONTAINER}"; exit 1; }

curl -sf "http://127.0.0.1:${API_PORT}/healthz"
echo ""
SPA_HDRS="$(curl -sI "http://127.0.0.1:${API_PORT}/")"
echo "${SPA_HDRS}"
echo "${SPA_HDRS}" | grep -qi "strict-transport-security:"
echo "${SPA_HDRS}" | grep -qi "permissions-policy:"
echo "${SPA_HDRS}" | grep -qi "frame-ancestors 'none'"

echo "=== 10. Real PG16 security hardening suite (A5/B1/B2/B4/C/D/E + Phase 2) ==="
DATABASE_URL_TEST="${APP_URL}" DATABASE_PLATFORM_URL_TEST="${OWNER_URL}" \
  go -C backend test -v -race -count=1 ./internal/testdb -run 'Test(A5|B1|B2|B4|C|D|E|Phase2)_'

# Ratchet coverage check on critical DB-backed service packages (floor: 70%; adjust to current-2% on initial baseline).
for pkg in ./internal/modules/ledger ./internal/modules/identity ./internal/modules/payments ./internal/modules/auction; do
  COV="$(DATABASE_URL_TEST="${APP_URL}" DATABASE_PLATFORM_URL_TEST="${OWNER_URL}" \
    go -C backend test -cover "${pkg}" | awk '/coverage:/ {for(i=1;i<=NF;i++) if($i ~ /%$/){gsub(/%/,"",$i); print $i; exit}}')"
  echo "Service coverage ${pkg}: ${COV:-0}%"
  awk -v c="${COV:-0}" 'BEGIN { if (c + 0 < 70.0) { print "WARN/FAIL: service coverage below 70% target (ratchet baseline current-2%)"; exit 1 } }'
done

echo "=== 11. Anchor-ledger + verify-ledger round-trip (file:// write-once dir) ==="
ANCHOR_DIR="$(mktemp -d)"
SEED_B64="$(openssl rand -base64 32)"
PUB_B64="$(node -e "const c=require('crypto');const seed=Buffer.from(process.argv[1],'base64');const pk=c.createPrivateKey({key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),seed]),format:'der',type:'pkcs8'});const spki=c.createPublicKey(pk).export({format:'der',type:'spki'});console.log(spki.subarray(-32).toString('base64'));" "${SEED_B64}")"
docker run --rm --network host \
  --entrypoint /usr/local/bin/harbourctl \
  -v "${ANCHOR_DIR}:/var/lib/harbouros/anchors" \
  -e APP_ENV=development \
  -e DATABASE_URL="${APP_URL}" \
  -e DATABASE_PLATFORM_URL="${PLAT_URL}" \
  -e ANCHOR_KEY_ID="verify-key-1" \
  -e ANCHOR_ED25519_PRIVATE_KEY="${SEED_B64}" \
  -e ANCHOR_BUCKET_URL="file:///var/lib/harbouros/anchors" \
  "${IMAGE_TAG}" anchor-ledger
docker run --rm --network host \
  --entrypoint /usr/local/bin/harbourctl \
  -v "${ANCHOR_DIR}:/var/lib/harbouros/anchors:ro" \
  -e APP_ENV=development \
  -e DATABASE_URL="${APP_URL}" \
  -e DATABASE_PLATFORM_URL="${PLAT_URL}" \
  -e ANCHOR_ED25519_PUBLIC_KEY="${PUB_B64}" \
  -e ANCHOR_BUCKET_URL="file:///var/lib/harbouros/anchors" \
  "${IMAGE_TAG}" verify-ledger --all-tenants --require-anchor
rm -rf "${ANCHOR_DIR}"

echo "=== 12. Playwright E2E against real PostgreSQL 16 ==="
DATABASE_URL="${APP_URL}" DATABASE_PLATFORM_URL="${PLAT_URL}" STATIC_DIR=dist PORT=3000 npm run test:e2e

echo "=== ALL CHECKS PASSED ==="

