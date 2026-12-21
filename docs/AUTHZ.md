# HarbourOS Authorization Matrix (`docs/AUTHZ.md`)

Generated source-of-truth snapshot matching `rbac.DefaultMatrix().Policies()` in `backend/internal/rbac/rbac.go`.
Enforced by `backend/internal/rbac/authz_drift_test.go` (CI fails on any route or role drift).

## Entity-Bound Roles (Fail-Closed Ownership)

Users with any entity-bound role must carry a non-empty `entityRefId` matching the target entity; missing or mismatched values always return `403 Forbidden`:

- `FISHERMAN_BOAT_OWNER`
- `WHOLESALE_BUYER`

## Route Policies

Roles in each row are sorted alphabetically. `ALL_ROLES` expands to `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER`.

| Method | Pattern | Allowed Access |
| --- | --- | --- |
| `GET` | `/healthz` | `PUBLIC` |
| `GET` | `/readyz` | `PUBLIC` |
| `POST` | `/api/v1/auth/otp/request` | `PUBLIC` |
| `POST` | `/api/v1/auth/otp/verify` | `PUBLIC` |
| `POST` | `/api/v1/auth/refresh` | `PUBLIC` |
| `POST` | `/api/v1/auth/logout` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `GET` | `/api/v1/auth/me` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `GET` | `/api/v1/setup/status` | `PUBLIC` |
| `POST` | `/api/v1/setup/bootstrap` | `PUBLIC` |
| `POST` | `/api/v1/webhooks/payments/razorpay` | `WEBHOOK_AUTH` |
| `POST` | `/api/v1/webhooks/bank-nodal` | `WEBHOOK_AUTH` |
| `GET` | `/api/v1/bootstrap` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `GET` | `/api/v1/events/stream` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `GET` | `/api/v1/metrics` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/tenants` | `SUPER_ADMIN` |
| `POST` | `/api/v1/tenants` | `SUPER_ADMIN` |
| `POST` | `/api/v1/tenants/{tenantId}/suspend` | `SUPER_ADMIN` |
| `POST` | `/api/v1/tenants/{tenantId}/reactivate` | `SUPER_ADMIN` |
| `POST` | `/api/v1/tenants/{tenantId}/offboard` | `SUPER_ADMIN` |
| `GET` | `/api/v1/tenants/{tenantId}/export` | `SUPER_ADMIN` |
| `POST` | `/api/v1/tenants/{tenantId}/users` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/operators` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/operators` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `PATCH` | `/api/v1/operators/{userId}` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/operators/{userId}/revoke-sessions` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/operators/{userId}/clear-otp-lockout` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/operators/{userId}/supervisor-pin` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/societies` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/species` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `POST` | `/api/v1/species` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/fishermen` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/vessels` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/buyers` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/auctioneer-licences` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/lots` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `POST` | `/api/v1/lots` | `HARBOUR_ADMIN, SUPER_ADMIN, WEIGHING_OPERATOR` |
| `POST` | `/api/v1/lots/{lotId}/inspect` | `AUTHORIZED_INSPECTOR, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/lots/{lotId}/void/request` | `HARBOUR_ADMIN, SUPER_ADMIN, WEIGHING_OPERATOR` |
| `POST` | `/api/v1/lots/{lotId}/void/approve` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/lots/{lotId}/withdraw` | `HARBOUR_ADMIN, SUPER_ADMIN, WEIGHING_OPERATOR` |
| `PATCH` | `/api/v1/lots/{lotId}/weight` | `HARBOUR_ADMIN, SUPER_ADMIN, WEIGHING_OPERATOR` |
| `GET` | `/api/v1/auction/floors` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `POST` | `/api/v1/auction/floors` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/auction/floors/{floorId}/active-lot` | `HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN` |
| `POST` | `/api/v1/auction/floor/bids` | `HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WHOLESALE_BUYER` |
| `POST` | `/api/v1/auction/floor/dutch/start` | `HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN` |
| `POST` | `/api/v1/auction/floor/dutch/stop` | `HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WHOLESALE_BUYER` |
| `POST` | `/api/v1/lots/{lotId}/allocate` | `HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN` |
| `POST` | `/api/v1/auction/sessions/{sessionId}/close` | `HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN` |
| `GET` | `/api/v1/ledger/verify` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/ledger/journals` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/ledger/reversals` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/beneficiaries/bank-accounts` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/beneficiaries/bank-accounts/{bankAccountId}/verify` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/payout-batches` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/payout-batches/{batchId}/file` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/payout-batches/{batchId}/reconcile-items` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/payments/intents` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN, WHOLESALE_BUYER` |
| `POST` | `/api/v1/bonus-releases` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/bonus-releases/{releaseId}/approve` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/bonus-releases/{releaseId}/report` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/notification-templates` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/notification-templates` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/gst-documents/from-allocation/{allocationId}` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/gst-documents/{documentId}/pdf` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `GET` | `/api/v1/gst-documents/gstr1` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `PATCH` | `/api/v1/saas/tenants/{tenantId}/subscription` | `SUPER_ADMIN` |
| `POST` | `/api/v1/saas/tenants/{tenantId}/invoices` | `SUPER_ADMIN` |
| `POST` | `/api/v1/saas/invoices/{saasInvoiceId}/mark-paid` | `SUPER_ADMIN` |
| `POST` | `/api/v1/saas/tenants/{tenantId}/enforce-grace` | `SUPER_ADMIN` |
| `GET` | `/api/v1/reports/sales` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `GET` | `/api/v1/reports/sales.csv` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `GET` | `/api/v1/reports/{reportType}` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `POST` | `/api/v1/auth/tenant-switch` | `SUPER_ADMIN` |
| `GET` | `/api/v1/auth/profile` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `PATCH` | `/api/v1/auth/profile` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `POST` | `/api/v1/auth/profile` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `PATCH` | `/api/v1/auth/locale` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `POST` | `/api/v1/auth/locale` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `GET` | `/api/v1/auth/session-history` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `POST` | `/api/v1/auth/consent` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `GET` | `/api/v1/privacy/export` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `POST` | `/api/v1/privacy/erase` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `GET` | `/api/v1/admin/users` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/admin/users` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `PATCH` | `/api/v1/admin/users/{userId}` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `PATCH` | `/api/v1/admin/users/{userId}/status` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/admin/users/{userId}/status` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/admin/users/{userId}/supervisor-pin` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/admin/users/{userId}/revoke-sessions` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/admin/users/{userId}/clear-otp-lockout` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/lots/open` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `POST` | `/api/v1/lots/verify-qr` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `POST` | `/api/v1/lots/{lotId}/reprint` | `HARBOUR_ADMIN, SUPER_ADMIN, WEIGHING_OPERATOR` |
| `POST` | `/api/v1/lots/{lotId}/ai-assist` | `AUTHORIZED_INSPECTOR, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/sync/commands` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `GET` | `/api/v1/auction/floor` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `POST` | `/api/v1/auction/floor/active-lot` | `HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN` |
| `POST` | `/api/v1/auction/floor/bid` | `HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WHOLESALE_BUYER` |
| `DELETE` | `/api/v1/auction/floor/bids/{bidId}` | `HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WHOLESALE_BUYER` |
| `POST` | `/api/v1/auction/sessions/{sessionId}/lease` | `HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN` |
| `GET` | `/api/v1/buyers/{buyerId}/summary` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN, WHOLESALE_BUYER` |
| `GET` | `/api/v1/buyers/{buyerId}/payment-intents` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN, WHOLESALE_BUYER` |
| `POST` | `/api/v1/buyers/{buyerId}/payment-intents` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN, WHOLESALE_BUYER` |
| `POST` | `/api/v1/buyers/{buyerId}/receipts` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/fishers/{fishermanId}/passbook` | `ACCOUNTANT, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/fishers/{fishermanId}/passbook.pdf` | `ACCOUNTANT, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/masterdata/species` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/masterdata/fishermen` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/masterdata/vessels` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/masterdata/buyers` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/masterdata/licences` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/masterdata/coop-societies` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/masterdata/sessions` | `HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN` |
| `POST` | `/api/v1/masterdata/{entityType}/{entityId}/deactivate` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/masterdata/import/{entityType}` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/beneficiary-bank-accounts` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/beneficiary-bank-accounts` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `DELETE` | `/api/v1/beneficiary-bank-accounts/{bankAccountId}` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/beneficiary-bank-accounts/{bankAccountId}/verify-manual` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/beneficiary-bank-accounts/{bankAccountId}/verify-penny-drop` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/payout-batches/{batchId}/items` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/payout-batches/{batchId}/submit` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/payout-batches/{batchId}/reconcile` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/payout-batches/{batchId}/retry-failed` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/payout-batches/bulk-reconcile` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/bonus-escrow-releases` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/bonus-escrow-releases` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/bonus-escrow-releases/schedule` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `PATCH` | `/api/v1/bonus-escrow-releases/schedule` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/bonus-escrow-releases/{releaseId}/approve` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/notifications/templates` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/notifications/templates` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `PUT` | `/api/v1/notifications/templates` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `DELETE` | `/api/v1/notifications/templates/{templateId}` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/notifications/outbox` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/notifications/outbox/process` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/notifications/outbox/{eventId}/requeue` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/gst-documents` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `GET` | `/api/v1/saas/invoices` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/saas/invoices/generate` | `SUPER_ADMIN` |
| `PATCH` | `/api/v1/saas/subscriptions/{tenantId}` | `SUPER_ADMIN` |
| `POST` | `/api/v1/saas/billing/evaluate-grace` | `SUPER_ADMIN` |
| `GET` | `/api/v1/benchmarks/harbours` | `SUPER_ADMIN` |
| `GET` | `/api/v1/governance/migrations` | `SUPER_ADMIN` |
| `GET` | `/api/v1/governance/trawl-ban` | `ACCOUNTANT, AUTHORIZED_INSPECTOR, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, LICENSED_AUCTIONEER, SUPER_ADMIN, WEIGHING_OPERATOR, WHOLESALE_BUYER` |
| `POST` | `/api/v1/governance/trawl-ban` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/governance/audit-archive` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/reports/shadow-diff` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/ledger/audit-imports` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/policies` | `SUPER_ADMIN` |
| `POST` | `/api/v1/floor-prices` | `HARBOUR_ADMIN, SUPER_ADMIN` |
| `GET` | `/api/v1/trip-settlements` | `ACCOUNTANT, FISHERMAN_BOAT_OWNER, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/trip-settlements` | `ACCOUNTANT, HARBOUR_ADMIN` |
| `POST` | `/api/v1/webhooks/reprocess/{webhookEventId}` | `ACCOUNTANT, SUPER_ADMIN` |
| `GET` | `/api/v1/payments/reconciliation` | `ACCOUNTANT, HARBOUR_ADMIN, SUPER_ADMIN` |
| `POST` | `/api/v1/admin/sms-quota/override` | `SUPER_ADMIN` |
