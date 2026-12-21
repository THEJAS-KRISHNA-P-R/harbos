import { ACT_16_2021_CITATIONS } from '@shared/contracts/statute.ts';

export type Role =
  | 'SUPER_ADMIN'
  | 'HARBOUR_ADMIN'
  | 'LICENSED_AUCTIONEER'
  | 'FISHERMAN_BOAT_OWNER'
  | 'WHOLESALE_BUYER'
  | 'WEIGHING_OPERATOR'
  | 'ACCOUNTANT'
  | 'AUTHORIZED_INSPECTOR';

export const ALL_ROLES: ReadonlyArray<Role> = [
  'SUPER_ADMIN',
  'HARBOUR_ADMIN',
  'LICENSED_AUCTIONEER',
  'FISHERMAN_BOAT_OWNER',
  'WHOLESALE_BUYER',
  'WEIGHING_OPERATOR',
  'ACCOUNTANT',
  'AUTHORIZED_INSPECTOR',
];

export type WorkspaceId =
  | 'weighing'
  | 'pit'
  | 'buyer'
  | 'fisher'
  | 'inspector'
  | 'harbour'
  | 'platform';

export interface WorkspaceDefinition {
  id: WorkspaceId;
  path: `/w/${WorkspaceId}`;
  titleEn: string;
  titleMl: string;
  subtitleEn: string;
  allowedRoles: ReadonlyArray<Role>;
  docksideMobile: boolean;
}

export const WORKSPACES: ReadonlyArray<WorkspaceDefinition> = [
  {
    id: 'weighing',
    path: '/w/weighing',
    titleEn: 'Weighing & Lots',
    titleMl: 'തൂക്കവും ലോട്ടുകളും',
    subtitleEn: 'Dockside vessel QR scan, species grading, scale capture & signed lot stickers',
    allowedRoles: ['WEIGHING_OPERATOR', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    docksideMobile: true,
  },
  {
    id: 'pit',
    path: '/w/pit',
    titleEn: 'Auction Pit Pad',
    titleMl: 'ലേലത്തട്ട് ടെർമിനൽ',
    subtitleEn: `Live lot keypad, leader lease fencing, Dutch clock & ${ACT_16_2021_CITATIONS.HARBOUR_COMMISSION_SPLIT} checks`,
    allowedRoles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    docksideMobile: true,
  },
  {
    id: 'buyer',
    path: '/w/buyer',
    titleEn: 'Buyer Clearing',
    titleMl: 'മൊത്തവ്യാപാരി പോർട്ടൽ',
    subtitleEn: 'Real-time credit bar, live lot watchlist, remote bidding, invoices & export dossiers',
    allowedRoles: ['WHOLESALE_BUYER', 'SUPER_ADMIN'],
    docksideMobile: false,
  },
  {
    id: 'fisher',
    path: '/w/fisher',
    titleEn: 'Fisher Passbook',
    titleMl: 'മത്സ്യത്തൊഴിലാളി പാസ്‌ബുക്ക്',
    subtitleEn: 'Transparent 5% Act split card, 40% bonus escrow balance, voice readout & statements',
    allowedRoles: ['FISHERMAN_BOAT_OWNER', 'SUPER_ADMIN'],
    docksideMobile: true,
  },
  {
    id: 'inspector',
    path: '/w/inspector',
    titleEn: 'Quality (s.21)',
    titleMl: 'ഗുണനിലവാര പരിശോധന (വകുപ്പ് 21)',
    subtitleEn: 'Organoleptic grading, core temperature check, unfit lot block & advisory AI assist',
    allowedRoles: ['AUTHORIZED_INSPECTOR', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    docksideMobile: true,
  },
  {
    id: 'harbour',
    path: '/w/harbour',
    titleEn: 'Harbour & Ledger',
    titleMl: 'ഹാർബർ അഡ്മിൻ & അക്കൗണ്ടിംഗ്',
    subtitleEn: 'Today board, s.19 floor prices, licences, payout batches, UTR reconcile, dual-key reversals & s.22 returns',
    allowedRoles: ['HARBOUR_ADMIN', 'ACCOUNTANT', 'SUPER_ADMIN'],
    docksideMobile: false,
  },
  {
    id: 'platform',
    path: '/w/platform',
    titleEn: 'Platform Admin',
    titleMl: 'പ്ലാറ്റ്ഫോം നിയന്ത്രണം',
    subtitleEn: 'Tenant provisioning, policy legal sign-offs, SHA-256 ledger verifier, SDK keys & system health',
    allowedRoles: ['SUPER_ADMIN'],
    docksideMobile: false,
  },
];

export interface RoutePolicy {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  pattern: string;
  roles: ReadonlyArray<Role> | 'PUBLIC';
  demoOnly?: boolean;
}

export const ROUTE_RBAC_MATRIX: ReadonlyArray<RoutePolicy> = [
  // Health & Readiness
  { method: 'GET', pattern: '/healthz', roles: 'PUBLIC' },
  { method: 'GET', pattern: '/readyz', roles: 'PUBLIC' },
  { method: 'GET', pattern: '/api/health', roles: 'PUBLIC' },

  // First-Run Setup (locked permanently once any active user exists)
  { method: 'GET', pattern: '/api/v1/setup/status', roles: 'PUBLIC' },
  { method: 'POST', pattern: '/api/v1/setup/bootstrap', roles: 'PUBLIC' },

  // Identity & Auth
  { method: 'POST', pattern: '/api/v1/auth/otp/request', roles: 'PUBLIC' },
  { method: 'POST', pattern: '/api/v1/auth/otp/verify', roles: 'PUBLIC' },
  { method: 'POST', pattern: '/api/v1/auth/refresh', roles: 'PUBLIC' },
  { method: 'POST', pattern: '/api/v1/auth/logout', roles: 'PUBLIC' },
  { method: 'POST', pattern: '/api/v1/auth/tenant-switch', roles: ['SUPER_ADMIN'] },
  { method: 'GET', pattern: '/api/v1/me', roles: ALL_ROLES },
  { method: 'GET', pattern: '/api/v1/auth/profile', roles: ALL_ROLES },
  {
    method: 'GET',
    pattern: '/api/v1/auth/session-history',
    roles: ['HARBOUR_ADMIN', 'ACCOUNTANT', 'SUPER_ADMIN'],
  },
  { method: 'POST', pattern: '/api/v1/auth/profile', roles: ALL_ROLES },
  { method: 'POST', pattern: '/api/v1/auth/locale', roles: ALL_ROLES },
  { method: 'POST', pattern: '/api/v1/auth/consent', roles: ALL_ROLES },

  // Privacy & DPDP (Phase 3.5)
  { method: 'GET', pattern: '/api/v1/privacy/export', roles: ALL_ROLES },
  { method: 'POST', pattern: '/api/v1/privacy/erase', roles: ALL_ROLES },

  // Workspace Bootstrap & Keyset Paged Read Endpoints (Phase 2.2 + Phase 3)
  { method: 'GET', pattern: '/api/v1/bootstrap', roles: ALL_ROLES },
  {
    method: 'GET',
    pattern: '/api/v1/fishers/:fishermanId/passbook',
    roles: ['FISHERMAN_BOAT_OWNER', 'ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/buyers/:buyerId/summary',
    roles: ['WHOLESALE_BUYER', 'ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  { method: 'GET', pattern: '/api/v1/events/stream', roles: ALL_ROLES },
  { method: 'GET', pattern: '/api/v1/lots/open', roles: ALL_ROLES },
  { method: 'GET', pattern: '/api/v1/lots', roles: ALL_ROLES },
  { method: 'GET', pattern: '/api/v1/allocations', roles: ALL_ROLES },
  { method: 'GET', pattern: '/api/v1/auction/floors', roles: ALL_ROLES },
  {
    method: 'POST',
    pattern: '/api/v1/auction/floors',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  { method: 'GET', pattern: '/api/v1/auction/floor', roles: ALL_ROLES },
  {
    method: 'POST',
    pattern: '/api/v1/auction/floor/active-lot',
    roles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/auction/floor/bid',
    roles: ['WHOLESALE_BUYER', 'LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/auction/floor/dutch/start',
    roles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/auction/floor/dutch/stop',
    roles: ['WHOLESALE_BUYER', 'LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'DELETE',
    pattern: '/api/v1/auction/floor/bids/:bidId',
    roles: ['WHOLESALE_BUYER', 'LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/auction/sessions/:sessionId/lease',
    roles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/auction/sessions/:sessionId/close',
    roles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/ledger/journals',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/audit-logs',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },

  // Platform & Observability
  {
    method: 'GET',
    pattern: '/api/v1/metrics',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/governance/migrations',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/benchmarks/harbours',
    roles: ['SUPER_ADMIN'],
  },

  // Lots, Sync, Quality Inspection & Auction Allocation
  {
    method: 'POST',
    pattern: '/api/v1/lots',
    roles: ['WEIGHING_OPERATOR', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/lots/verify-qr',
    roles: ALL_ROLES,
  },
  {
    method: 'POST',
    pattern: '/api/v1/lots/:lotId/reprint',
    roles: ['WEIGHING_OPERATOR', 'LICENSED_AUCTIONEER', 'ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/sync/commands',
    roles: ['WEIGHING_OPERATOR', 'AUTHORIZED_INSPECTOR', 'LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/lots/:lotId/inspect',
    roles: ['AUTHORIZED_INSPECTOR', 'HARBOUR_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/lots/:lotId/void',
    roles: ['WEIGHING_OPERATOR', 'AUTHORIZED_INSPECTOR', 'LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/lots/:lotId/withdraw',
    roles: ['FISHERMAN_BOAT_OWNER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'PATCH',
    pattern: '/api/v1/lots/:lotId/weight',
    roles: ['WEIGHING_OPERATOR', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/lots/:lotId/ai-assist',
    roles: ['AUTHORIZED_INSPECTOR', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/lots/:lotId/allocate',
    roles: ['LICENSED_AUCTIONEER', 'HARBOUR_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/floor-prices',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },

  // Beneficiary Bank Accounts, Payment Intents & Provider Webhooks (Phase 2)
  {
    method: 'GET',
    pattern: '/api/v1/beneficiary-bank-accounts',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/beneficiary-bank-accounts',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/beneficiary-bank-accounts/:bankAccountId/verify-penny-drop',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/beneficiary-bank-accounts/:bankAccountId/verify-manual',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'DELETE',
    pattern: '/api/v1/beneficiary-bank-accounts/:bankAccountId',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/buyers/:buyerId/payment-intents',
    roles: ['WHOLESALE_BUYER', 'ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/buyers/:buyerId/payment-intents',
    roles: ['WHOLESALE_BUYER', 'ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/webhooks/payments/razorpay',
    roles: 'PUBLIC',
  },
  {
    method: 'POST',
    pattern: '/api/v1/webhooks/reprocess/:webhookEventId',
    roles: ['ACCOUNTANT', 'SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/payments/reconciliation',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/admin/sms-quota/override',
    roles: ['SUPER_ADMIN'],
  },

  // Payouts, Bank Webhook, Buyer Receipts & Ledger
  {
    method: 'POST',
    pattern: '/api/v1/webhooks/bank-nodal',
    roles: 'PUBLIC',
  },
  {
    method: 'GET',
    pattern: '/api/v1/ledger/audit-imports',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/payout-batches',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/payout-batches/:batchId/items',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/payout-batches/:batchId/file',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/payout-batches/:batchId/submit',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/payout-batches/:batchId/reconcile-items',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/payout-batches/:batchId/retry-failed',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/payout-batches/:batchId/reconcile',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/payout-batches/bulk-reconcile',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/buyers/:buyerId/receipts',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/ledger/reversals',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/ledger/verify',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/bonus-escrow-releases',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'PATCH',
    pattern: '/api/v1/bonus-escrow-releases/schedule',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/bonus-escrow-releases',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/bonus-escrow-releases/:releaseId/approve',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },

  // Tenancy & Policies
  {
    method: 'POST',
    pattern: '/api/v1/tenants',
    roles: ['SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/tenants/:tenantId/users',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/policies',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN'],
  },

  // Masterdata CRUD & Bulk CSV Import (Phase 3.2)
  {
    method: 'GET',
    pattern: '/api/v1/masterdata/:entityType',
    roles: ['HARBOUR_ADMIN', 'ACCOUNTANT', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/masterdata/coop-societies',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/masterdata/fishermen',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/masterdata/vessels',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/masterdata/buyers',
    roles: ['HARBOUR_ADMIN', 'ACCOUNTANT', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/masterdata/licences',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/masterdata/species',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/masterdata/sessions',
    roles: ['HARBOUR_ADMIN', 'LICENSED_AUCTIONEER', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/masterdata/:entityType/:id/deactivate',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/masterdata/import/:entityType',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },

  // Reports & Shadow-Pilot Diff (Phase 3.4)
  {
    method: 'GET',
    pattern: '/api/v1/reports/:reportType',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/reports/shadow-diff',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },

  // Outbox Notifications Status & Dead-Letter Ops (Phase 3.1+)
  {
    method: 'GET',
    pattern: '/api/v1/notifications/outbox',
    roles: ['HARBOUR_ADMIN', 'ACCOUNTANT', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/notifications/outbox/:eventId/requeue',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/notifications/outbox/process',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },

  // NPCI UPI Escrow Webhook, Persisted Boat Trip Ledger & Seasonal Governance
  {
    method: 'POST',
    pattern: '/api/v1/webhooks/upi-topup',
    roles: 'PUBLIC',
  },
  {
    method: 'GET',
    pattern: '/api/v1/trip-settlements',
    roles: ['FISHERMAN_BOAT_OWNER', 'ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/trip-settlements',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/governance/trawl-ban',
    roles: ALL_ROLES,
  },
  {
    method: 'POST',
    pattern: '/api/v1/governance/trawl-ban',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/governance/audit-archive',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },

  // Phase 4: Operator & Tenant Lifecycle Management
  {
    method: 'GET',
    pattern: '/api/v1/admin/users',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'PATCH',
    pattern: '/api/v1/admin/users/:userId',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/admin/users/:userId/status',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/admin/users/:userId/revoke-sessions',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/admin/users/:userId/clear-otp-lockout',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/admin/users/:userId/supervisor-pin',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/tenants',
    roles: ['SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/tenants/:tenantId/suspend',
    roles: ['SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/tenants/:tenantId/reactivate',
    roles: ['SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/tenants/:tenantId/offboard',
    roles: ['SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/tenants/:tenantId/export',
    roles: ['SUPER_ADMIN'],
  },

  // Phase 4: Notification DLT Template Registry
  {
    method: 'GET',
    pattern: '/api/v1/notifications/templates',
    roles: ['HARBOUR_ADMIN', 'ACCOUNTANT', 'SUPER_ADMIN'],
  },
  {
    method: 'PUT',
    pattern: '/api/v1/notifications/templates',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'DELETE',
    pattern: '/api/v1/notifications/templates/:templateId',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },

  // Phase 4: GST Documents (Tax Invoices, Bills of Supply, PDF & GSTR-1)
  {
    method: 'GET',
    pattern: '/api/v1/gst-documents',
    roles: ['WHOLESALE_BUYER', 'ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/gst-documents/from-allocation/:allocationId',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/gst-documents/gstr1',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/gst-documents/:documentId/pdf',
    roles: ['WHOLESALE_BUYER', 'ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
  },

  // Phase 4: Mode A SaaS Billing & Grace Period Governance
  {
    method: 'GET',
    pattern: '/api/v1/saas/subscriptions',
    roles: ['HARBOUR_ADMIN', 'ACCOUNTANT', 'SUPER_ADMIN'],
  },
  {
    method: 'PUT',
    pattern: '/api/v1/saas/subscriptions/:tenantId',
    roles: ['SUPER_ADMIN'],
  },
  {
    method: 'GET',
    pattern: '/api/v1/saas/invoices',
    roles: ['HARBOUR_ADMIN', 'ACCOUNTANT', 'SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/saas/invoices/generate',
    roles: ['SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/saas/invoices/:saasInvoiceId/mark-paid',
    roles: ['SUPER_ADMIN'],
  },
  {
    method: 'POST',
    pattern: '/api/v1/saas/billing/evaluate-grace',
    roles: ['SUPER_ADMIN'],
  },
];
