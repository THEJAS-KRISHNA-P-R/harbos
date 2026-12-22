#!/usr/bin/env bash
set -euo pipefail

# HarbourOS Full Verification Script
# Every UNVERIFIED check runs as its own separate, named step so any failure points at one item.
# Run on a machine with git, go 1.24+, node 22+, docker, psql/postgres 16, openssl, curl.

PG_CONTAINER="harbouros-verify-pg"
APP_CONTAINER="harbouros-verify-api"
PG_PASS="verify_owner_pw_2026"
APP_PASS="verify_app_pw_2026"
PLAT_PASS="verify_plat_pw_2026"
PG_PORT="55432"
API_PORT="18088"
IMAGE_TAG="harbouros:verify"

OWNER_URL="postgresql://postgres:${PG_PASS}@127.0.0.1:${PG_PORT}/harbouros_verify?sslmode=disable"
APP_URL="postgresql://harbour_app:${APP_PASS}@127.0.0.1:${PG_PORT}/harbouros_verify?sslmode=disable"
PLAT_URL="postgresql://harbour_platform:${PLAT_PASS}@127.0.0.1:${PG_PORT}/harbouros_verify?sslmode=disable"

cleanup() {
  docker rm -f "${APP_CONTAINER}" >/dev/null 2>&1 || true
  docker rm -f "${PG_CONTAINER}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

step() {
  echo ""
  echo "=================================================================="
  echo "STEP $1: $2"
  echo "=================================================================="
}

# --- Tooling & Local Node Checks ---
step "01" "Tooling availability check"
for bin in git go node npm docker openssl curl; do
  command -v "${bin}" >/dev/null || { echo "MISSING REQUIRED TOOL: ${bin}"; exit 1; }
done
git status --short || true

step "02" "Distroless base image digest inspection"
docker buildx imagetools inspect gcr.io/distroless/static-debian12:nonroot | grep -E 'Name:|Digest:' || true

step "03" "Node dependency audit (prod)"
npm audit --omit=dev --audit-level=high

step "04" "Node lockfile sync check"
npm run check:lockfile

step "05" "GitHub Actions SHA pin check"
npm run check:actions

step "06" "Migration static hygiene check"
npm run check:migrations

step "07" "Frontend TypeScript lint"
npm run lint

step "08" "i18n completeness check"
npm run check:i18n

step "09" "Architecture boundary check"
npm run check:boundaries

step "10" "WCAG contrast check"
npm run check:contrast

step "11" "Node unit tests (including offline queue lease-expiry tests)"
npx tsx --test tests/unit/*.test.ts

# --- Go Static & Pure Unit Checks ---
step "12" "Go vet (./...)"
go -C backend vet ./...

step "13" "Go build (./...)"
go -C backend build ./...

step "14" "Go pure domain tests & >=90% coverage: internal/domain/money"
COV="$(go -C backend test -race -count=1 -cover ./internal/domain/money | awk '/coverage:/ {for(i=1;i<=NF;i++) if($i ~ /%$/){gsub(/%/,"",$i); print $i; exit}}')"
echo "Coverage internal/domain/money: ${COV:-0}%"
awk -v c="${COV:-0}" 'BEGIN { if (c + 0 < 90.0) { print "FAIL: below 90% floor"; exit 1 } }'

step "15" "Go fuzz smoke test: internal/domain/money"
go -C backend test ./internal/domain/money -fuzz=Fuzz -fuzztime=10s

step "16" "Go pure domain tests & >=90% coverage: internal/domain/gst"
COV="$(go -C backend test -race -count=1 -cover ./internal/domain/gst | awk '/coverage:/ {for(i=1;i<=NF;i++) if($i ~ /%$/){gsub(/%/,"",$i); print $i; exit}}')"
echo "Coverage internal/domain/gst: ${COV:-0}%"
awk -v c="${COV:-0}" 'BEGIN { if (c + 0 < 90.0) { print "FAIL: below 90% floor"; exit 1 } }'

step "17" "Go fuzz smoke test: internal/domain/gst"
go -C backend test ./internal/domain/gst -fuzz=Fuzz -fuzztime=10s

step "18" "Go pure domain tests & >=90% coverage: internal/domain/tripsettlement"
COV="$(go -C backend test -race -count=1 -cover ./internal/domain/tripsettlement | awk '/coverage:/ {for(i=1;i<=NF;i++) if($i ~ /%$/){gsub(/%/,"",$i); print $i; exit}}')"
echo "Coverage internal/domain/tripsettlement: ${COV:-0}%"
awk -v c="${COV:-0}" 'BEGIN { if (c + 0 < 90.0) { print "FAIL: below 90% floor"; exit 1 } }'

step "19" "Go unit tests: internal/auth (Phase 2)"
go -C backend test -v -race -count=1 ./internal/auth

step "20" "Go unit tests: internal/config (Phase 2 validation)"
go -C backend test -v -race -count=1 ./internal/config

step "21" "Go unit tests: internal/db (RetryTx helper)"
go -C backend test -v -race -count=1 ./internal/db

step "22" "Go RBAC drift test: TestAuthzDocsDrift"
go -C backend test -v -count=1 ./internal/rbac -run '^TestAuthzDocsDrift$'

step "23" "Go RBAC fail-closed test: TestRequireEntityRefFailClosed"
go -C backend test -v -count=1 ./internal/rbac -run '^TestRequireEntityRefFailClosed$'

step "24" "Go vulnerability scan: govulncheck"
go -C backend run golang.org/x/vuln/cmd/govulncheck@v1.1.4 ./...

step "25" "Go linter: golangci-lint (backend/.golangci.yml)"
go -C backend run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.1.6 run ./...

# --- Build & Docker Image ---
step "26" "Full npm run check (build + bundle budget + deploy manifest check)"
npm run check

step "27" "Docker build production distroless image"
docker build --no-cache -t "${IMAGE_TAG}" .

step "28" "Docker non-root user assertion"
IMG_USER="$(docker image inspect -f '{{.Config.User}}' "${IMAGE_TAG}")"
echo "Container Config.User = ${IMG_USER}"
if [ -z "${IMG_USER}" ] || [ "${IMG_USER}" = "0" ] || [ "${IMG_USER}" = "root" ] || [ "${IMG_USER}" = "0:0" ]; then
  echo "FAIL: container must run as non-root"
  exit 1
fi

# --- PostgreSQL 16 Bootstrap & Role Matrix ---
step "29" "Start PostgreSQL 16 container"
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

step "30" "Run one-shot harbourctl migrate (including 027_phase2_hardening.sql)"
docker run --rm --network host \
  --entrypoint /usr/local/bin/harbourctl \
  -e APP_ENV=development \
  -e DATABASE_URL="${OWNER_URL}" \
  -e DATABASE_PLATFORM_URL="${OWNER_URL}" \
  "${IMAGE_TAG}" migrate --dir /app/db/migrations
docker exec "${PG_CONTAINER}" psql -U postgres -d harbouros_verify -v ON_ERROR_STOP=1 \
  -c "ALTER ROLE harbour_app WITH PASSWORD '${APP_PASS}';" \
  -c "ALTER ROLE harbour_platform WITH PASSWORD '${PLAT_PASS}';"

step "31" "Verify 023/027 ownership, RLS, GRANT OPTION & role membership matrix"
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
"

# --- Refuse-to-boot Negative Tests (Each Separate) ---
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

step "32" "Refuse-to-execute: apply-owner-rls post-migration 023"
if docker run --rm --entrypoint /usr/local/bin/harbourctl \
  -e APP_ENV=development -e DATABASE_URL="${OWNER_URL}" -e DATABASE_PLATFORM_URL="${OWNER_URL}" \
  "${IMAGE_TAG}" apply-owner-rls >/dev/null 2>&1; then
  echo "FAIL: apply-owner-rls must refuse to execute post-migration 023"
  exit 1
fi
echo "PASS: apply-owner-rls refused"

step "33" "Refuse-to-boot: missing secrets in production"
assert_refused "missing secrets" -e APP_ENV=production

step "34" "Refuse-to-boot: repeated-char secret in production"
assert_refused "repeated-char secret" \
  -e APP_ENV=production -e DATABASE_URL="${APP_URL}" -e DATABASE_PLATFORM_URL="${PLAT_URL}" \
  -e JWT_ACCESS_SECRET="$(printf 'a%.0s' {1..40})" -e QR_HMAC_SECRET="${S2}" \
  -e PAYMENTS_WEBHOOK_SECRET="${S3}" -e BANK_NODAL_WEBHOOK_SECRET="${S4}" -e APP_ENCRYPTION_KEY="${S5}" \
  -e PAYMENTS_PROVIDER=razorpay -e RAZORPAY_KEY_ID=rzp_live_123456 -e RAZORPAY_KEY_SECRET=rzp_sec_123456 \
  -e SMS_PROVIDER=msg91 -e MSG91_AUTH_KEY=k -e MSG91_OTP_TEMPLATE_ID=1 -e MSG91_LOT_SOLD_TEMPLATE_ID=2 -e MSG91_PAYOUT_READY_TEMPLATE_ID=3 \
  -e SMS_DAILY_CAP=500

step "35" "Refuse-to-boot: rzp_test_ key in production"
assert_refused "rzp_test_ key in prod" \
  -e APP_ENV=production -e DATABASE_URL="${APP_URL}" -e DATABASE_PLATFORM_URL="${PLAT_URL}" \
  -e JWT_ACCESS_SECRET="${S1}" -e QR_HMAC_SECRET="${S2}" \
  -e PAYMENTS_WEBHOOK_SECRET="${S3}" -e BANK_NODAL_WEBHOOK_SECRET="${S4}" -e APP_ENCRYPTION_KEY="${S5}" \
  -e PAYMENTS_PROVIDER=razorpay -e RAZORPAY_KEY_ID=rzp_test_123456 -e RAZORPAY_KEY_SECRET=rzp_sec_123456 \
  -e SMS_PROVIDER=msg91 -e MSG91_AUTH_KEY=k -e MSG91_OTP_TEMPLATE_ID=1 -e MSG91_LOT_SOLD_TEMPLATE_ID=2 -e MSG91_PAYOUT_READY_TEMPLATE_ID=3 \
  -e SMS_DAILY_CAP=500

step "36" "Refuse-to-boot: identical app and platform DB URL in production"
assert_refused "same app and platform DB URL" \
  -e APP_ENV=production -e DATABASE_URL="${APP_URL}" -e DATABASE_PLATFORM_URL="${APP_URL}" \
  -e JWT_ACCESS_SECRET="${S1}" -e QR_HMAC_SECRET="${S2}" \
  -e PAYMENTS_WEBHOOK_SECRET="${S3}" -e BANK_NODAL_WEBHOOK_SECRET="${S4}" -e APP_ENCRYPTION_KEY="${S5}" \
  -e PAYMENTS_PROVIDER=razorpay -e RAZORPAY_KEY_ID=rzp_live_123456 -e RAZORPAY_KEY_SECRET=rzp_sec_123456 \
  -e SMS_PROVIDER=msg91 -e MSG91_AUTH_KEY=k -e MSG91_OTP_TEMPLATE_ID=1 -e MSG91_LOT_SOLD_TEMPLATE_ID=2 -e MSG91_PAYOUT_READY_TEMPLATE_ID=3 \
  -e SMS_DAILY_CAP=500

step "37" "Refuse-to-boot: missing SMS_DAILY_CAP in production"
assert_refused "missing SMS_DAILY_CAP" \
  -e APP_ENV=production -e DATABASE_URL="${APP_URL}" -e DATABASE_PLATFORM_URL="${PLAT_URL}" \
  -e JWT_ACCESS_SECRET="${S1}" -e QR_HMAC_SECRET="${S2}" \
  -e PAYMENTS_WEBHOOK_SECRET="${S3}" -e BANK_NODAL_WEBHOOK_SECRET="${S4}" -e APP_ENCRYPTION_KEY="${S5}" \
  -e PAYMENTS_PROVIDER=razorpay -e RAZORPAY_KEY_ID=rzp_live_123456 -e RAZORPAY_KEY_SECRET=rzp_sec_123456 \
  -e SMS_PROVIDER=msg91 -e MSG91_AUTH_KEY=k -e MSG91_OTP_TEMPLATE_ID=1 -e MSG91_LOT_SOLD_TEMPLATE_ID=2 -e MSG91_PAYOUT_READY_TEMPLATE_ID=3

step "38" "Refuse-to-boot: OTP_DEV_ECHO=true in staging/production"
assert_refused "OTP_DEV_ECHO=true in production" \
  -e APP_ENV=production -e OTP_DEV_ECHO=true -e DATABASE_URL="${APP_URL}" -e DATABASE_PLATFORM_URL="${PLAT_URL}" \
  -e JWT_ACCESS_SECRET="${S1}" -e QR_HMAC_SECRET="${S2}" \
  -e PAYMENTS_WEBHOOK_SECRET="${S3}" -e BANK_NODAL_WEBHOOK_SECRET="${S4}" -e APP_ENCRYPTION_KEY="${S5}" \
  -e PAYMENTS_PROVIDER=razorpay -e RAZORPAY_KEY_ID=rzp_live_123456 -e RAZORPAY_KEY_SECRET=rzp_sec_123456 \
  -e SMS_PROVIDER=msg91 -e MSG91_AUTH_KEY=k -e MSG91_OTP_TEMPLATE_ID=1 -e MSG91_LOT_SOLD_TEMPLATE_ID=2 -e MSG91_PAYOUT_READY_TEMPLATE_ID=3 \
  -e SMS_DAILY_CAP=500

# --- Happy-Path Production Boot & Headers ---
step "39" "Happy-path production boot, /healthz & security headers"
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
  -e SMS_DAILY_CAP=500 \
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

# --- Individual Real PG16 Security & Phase 2 Tests ---
run_pg_test() {
  local num="$1" label="$2" pkg="$3" test_name="$4"
  step "${num}" "${label}"
  DATABASE_URL_TEST="${APP_URL}" DATABASE_PLATFORM_URL_TEST="${OWNER_URL}" \
    go -C backend test -v -race -count=1 "${pkg}" -run "^${test_name}$"
}

run_pg_test "40" "PG16: TestRealPG16MigrationsAndStrictRLS" ./internal/testdb TestRealPG16MigrationsAndStrictRLS
run_pg_test "41" "PG16: TestLedgerAppendOnlyPrivileges" ./internal/testdb TestLedgerAppendOnlyPrivileges
run_pg_test "42" "PG16: TestA5_RoleOwnershipAndPrivilegeDenials" ./internal/testdb TestA5_RoleOwnershipAndPrivilegeDenials
run_pg_test "43" "PG16: TestB1_BalanceAuditViewRespectsRLS" ./internal/testdb TestB1_BalanceAuditViewRespectsRLS
run_pg_test "44" "PG16: TestB2_ExportTenantDataIsolationAndNoSecrets" ./internal/testdb TestB2_ExportTenantDataIsolationAndNoSecrets
run_pg_test "45" "PG16: TestB4_PoolMaxConns2ConcurrentIsolation" ./internal/testdb TestB4_PoolMaxConns2ConcurrentIsolation
run_pg_test "46" "PG16: TestC_DBEnforcedDoubleEntryNegative" ./internal/testdb TestC_DBEnforcedDoubleEntryNegative
run_pg_test "47" "PG16: TestD_ConcurrentHashChainAndForkRejected" ./internal/testdb TestD_ConcurrentHashChainAndForkRejected
run_pg_test "48" "PG16: TestE_FencingAndRequestHashConstraints" ./internal/testdb TestE_FencingAndRequestHashConstraints
run_pg_test "49" "PG16: TestPhase2_FencingTriggerRejectsExpiredLease" ./internal/testdb TestPhase2_FencingTriggerRejectsExpiredLease
run_pg_test "50" "PG16: TestPhase2_WebhookQuarantineAndBankUTRUniqueness" ./internal/testdb TestPhase2_WebhookQuarantineAndBankUTRUniqueness
run_pg_test "51" "PG16: TestPhase2_ReconciliationDetectsForgedReceipt" ./internal/testdb TestPhase2_ReconciliationDetectsForgedReceipt
run_pg_test "52" "PG16: TestPhase2_RequestOTPGeneric200AndEqualizedTiming" ./internal/testdb TestPhase2_RequestOTPGeneric200AndEqualizedTiming
run_pg_test "53" "PG16: TestPhase2_VerifyOTP20ParallelWrongGuesses" ./internal/testdb TestPhase2_VerifyOTP20ParallelWrongGuesses
run_pg_test "54" "PG16: TestPhase2_SwallowedErrorFailureInjection_Billing" ./internal/testdb TestPhase2_SwallowedErrorFailureInjection_Billing
run_pg_test "55" "PG16 HTTP: TestPhase2_CriticalSecurityRegressions" ./internal/httpserver TestPhase2_CriticalSecurityRegressions
run_pg_test "56" "PG16 HTTP: TestPhase2_SuspendedTenantDefaultDenyAndAllowlist" ./internal/httpserver TestPhase2_SuspendedTenantDefaultDenyAndAllowlist
run_pg_test "57" "PG16 HTTP: TestPhase2_TenantSwitchAuthzExistenceActiveAndAudit" ./internal/httpserver TestPhase2_TenantSwitchAuthzExistenceActiveAndAudit
run_pg_test "58" "PG16 HTTP: TestPhase2_AuditEventsForManualReceiptsAndGetExports" ./internal/httpserver TestPhase2_AuditEventsForManualReceiptsAndGetExports
run_pg_test "59" "PG16 HTTP: TestPhase2_AdminUsersAndProfileRoutesUseWithTenantRLS" ./internal/httpserver TestPhase2_AdminUsersAndProfileRoutesUseWithTenantRLS
run_pg_test "60" "PG16 HTTP Fault: TestPhase2_SwallowedErrorFailureInjection_AuctionEnrich" ./internal/httpserver TestPhase2_SwallowedErrorFailureInjection_AuctionEnrich
run_pg_test "61" "PG16 HTTP: TestPhaseG2_FullHarbourDay_ZeroDemo_TwoParallelFloors_And_LedgerIntegrity" ./internal/httpserver TestPhaseG2_FullHarbourDay_ZeroDemo_TwoParallelFloors_And_LedgerIntegrity
run_pg_test "62" "PG16 HTTP: TestPhaseG2_600LotsMorning_KeysetPagination_And_RoleFiltering" ./internal/httpserver TestPhaseG2_600LotsMorning_KeysetPagination_And_RoleFiltering
run_pg_test "63" "PG16 HTTP: TestPhaseG3_Payouts_Webhooks_BonusEscrow_DLT_GST_SaaS_And_Reports" ./internal/httpserver TestPhaseG3_Payouts_Webhooks_BonusEscrow_DLT_GST_SaaS_And_Reports

# --- Individual Service Coverage Floors ---
run_cov_check() {
  local num="$1" pkg="$2"
  step "${num}" "Service coverage floor (>=70%): ${pkg}"
  COV="$(DATABASE_URL_TEST="${APP_URL}" DATABASE_PLATFORM_URL_TEST="${OWNER_URL}" \
    go -C backend test -cover "${pkg}" | awk '/coverage:/ {for(i=1;i<=NF;i++) if($i ~ /%$/){gsub(/%/,"",$i); print $i; exit}}')"
  echo "Service coverage ${pkg}: ${COV:-0}%"
  awk -v c="${COV:-0}" 'BEGIN { if (c + 0 < 70.0) { print "FAIL: service coverage below 70% floor"; exit 1 } }'
}

run_cov_check "64" ./internal/modules/ledger
run_cov_check "65" ./internal/modules/identity
run_cov_check "66" ./internal/modules/payments
run_cov_check "67" ./internal/modules/auction

# --- Anchor & E2E ---
step "68" "Anchor-ledger + verify-ledger round-trip (file:// write-once dir)"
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

step "69" "Playwright E2E against real PostgreSQL 16"
DATABASE_URL="${APP_URL}" DATABASE_PLATFORM_URL="${PLAT_URL}" STATIC_DIR=dist PORT=3000 npm run test:e2e

# --- Operator Access Grants (Request A) & Demo/Onboarding (Request B) ---
step "70" "RBAC GrantScope completeness & docs/AUTHZ.md drift test"
go -C backend test -v -run '^(TestAuthzDocsDrift|TestSuperAdminTenantRoutesRequireGrantScope)$' ./internal/rbac

step "71" "Operator access HTTP grant matrix, revoke, expiry & audit_logs.grant_id"
DATABASE_URL_TEST="${APP_URL}" DATABASE_PLATFORM_URL_TEST="${OWNER_URL}" \
  go -C backend test -v -run '^TestOperatorAccess_GrantMatrixAndNoBreakGlass$' ./internal/httpserver

step "72" "Operator access step-up OTP freshness (<5m)"
DATABASE_URL_TEST="${APP_URL}" DATABASE_PLATFORM_URL_TEST="${OWNER_URL}" \
  go -C backend test -v -run '^TestOperatorAccess_StepUpOTPFreshnessRejectsStaleOTP$' ./internal/httpserver

step "73" "Operator access PG16 constraints, triggers & RESTRICTIVE RLS backstop"
DATABASE_URL_TEST="${APP_URL}" DATABASE_PLATFORM_URL_TEST="${OWNER_URL}" \
  go -C backend test -v -run '^TestOperatorAccess_DBConstraintsAndTriggers$' ./internal/testdb

step "74" "Onboarding masterdata CSV dry-run validation (incl. licences Act 16 s.5)"
DATABASE_URL_TEST="${APP_URL}" DATABASE_PLATFORM_URL_TEST="${OWNER_URL}" \
  go -C backend test -v -run '^TestOnboarding_MasterdataCSVDryRunIncludesLicences$' ./internal/httpserver

step "75" "Frontend operator-access client helper unit tests"
npx tsx --test tests/unit/operator-access.test.ts

step "76" "Refuse-to-execute: harbourctl demo-seed in production"
if docker run --rm --entrypoint /usr/local/bin/harbourctl \
  -e APP_ENV=production -e DATABASE_URL="${APP_URL}" -e DATABASE_PLATFORM_URL="${PLAT_URL}" \
  "${IMAGE_TAG}" demo-seed >/dev/null 2>&1; then
  echo "FAIL: demo-seed must refuse APP_ENV=production"
  exit 1
fi
echo "PASS: demo-seed refused APP_ENV=production"

step "77" "Refuse-to-execute: harbourctl demo-seed in staging"
if docker run --rm --entrypoint /usr/local/bin/harbourctl \
  -e APP_ENV=staging -e DATABASE_URL="${APP_URL}" -e DATABASE_PLATFORM_URL="${PLAT_URL}" \
  "${IMAGE_TAG}" demo-seed >/dev/null 2>&1; then
  echo "FAIL: demo-seed must refuse APP_ENV=staging"
  exit 1
fi
echo "PASS: demo-seed refused APP_ENV=staging"

echo ""
echo "=== ALL 77 STEPS PASSED ==="
