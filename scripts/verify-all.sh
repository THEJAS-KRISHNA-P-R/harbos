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

echo "=== 2. Node audit, lockfile, typecheck, i18n, boundaries, contrast, unit tests ==="
npm audit --omit=dev --audit-level=high
npm run check:lockfile
npm run check:actions
npm run lint
npm run check:i18n
npm run check:boundaries
npm run check:contrast
npx tsx --test tests/unit/*.test.ts

echo "=== 3. Go vet, build, race tests, govulncheck, golangci-lint ==="
go -C backend vet ./...
go -C backend build ./...
go -C backend test -p 1 -race -count=1 ./...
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

echo "=== 6. Start PostgreSQL 16 and run one-shot harbourctl migrate ==="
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

echo "=== 7. Verify ledger/payments/core privilege matrix in PostgreSQL 16 ==="
docker exec "${PG_CONTAINER}" psql -U postgres -d harbouros_verify -c "\du harbour_*" -c "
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
"

echo "=== 8. Refuse-to-boot negative tests ==="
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

echo "=== 10. Playwright E2E against real PostgreSQL 16 ==="
DATABASE_URL="${APP_URL}" DATABASE_PLATFORM_URL="${PLAT_URL}" STATIC_DIR=dist PORT=3000 npm run test:e2e

echo "=== ALL CHECKS PASSED ==="
