import { route } from '@server/platform/http-route.ts';
import {
  adminTenantIdParamsSchema,
  adminUserIdParamsSchema,
  listAdminUsersQuerySchema,
  revokeUserSessionsBodySchema,
  setSupervisorPinBodySchema,
  setUserStatusBodySchema,
  tenantLifecycleReasonBodySchema,
  tenantReactivateBodySchema,
  updateAdminUserBodySchema,
} from './schemas.ts';
import {
  clearManagedUserOtpLockout,
  exportTenantDataBundle,
  listManagedUsers,
  listPlatformTenants,
  offboardTenantWithExport,
  reactivateTenant,
  revokeManagedUserSessions,
  setManagedUserStatus,
  setManagedUserSupervisorPin,
  suspendTenant,
  updateManagedUser,
} from './service.ts';

export const adminRoutes = [
  route({
    method: 'GET',
    path: '/api/v1/admin/users',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN'],
    summary: 'List and search operators (scoped to harbour for HARBOUR_ADMIN)',
    tags: ['Admin'],
    query: listAdminUsersQuerySchema,
    handler: async (ctx) => listManagedUsers(ctx.platformDb, ctx.auth!, ctx.query),
  }),

  route({
    method: 'PATCH',
    path: '/api/v1/admin/users/:userId',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN'],
    summary: 'Edit operator name, role, entity link, or locale (with anti-escalation)',
    tags: ['Admin'],
    params: adminUserIdParamsSchema,
    body: updateAdminUserBodySchema,
    handler: async (ctx) =>
      updateManagedUser(ctx.platformDb, ctx.auth!, ctx.params.userId, ctx.body),
  }),

  route({
    method: 'POST',
    path: '/api/v1/admin/users/:userId/status',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN'],
    summary: 'Deactivate or reactivate an operator account (audited)',
    tags: ['Admin'],
    params: adminUserIdParamsSchema,
    body: setUserStatusBodySchema,
    handler: async (ctx) =>
      setManagedUserStatus(ctx.platformDb, ctx.auth!, ctx.params.userId, ctx.body),
  }),

  route({
    method: 'POST',
    path: '/api/v1/admin/users/:userId/revoke-sessions',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN'],
    summary: 'Immediately revoke active JWTs and refresh tokens for an operator',
    tags: ['Admin'],
    params: adminUserIdParamsSchema,
    body: revokeUserSessionsBodySchema,
    handler: async (ctx) =>
      revokeManagedUserSessions(
        ctx.platformDb,
        ctx.auth!,
        ctx.params.userId,
        ctx.body.reason
      ),
  }),

  route({
    method: 'POST',
    path: '/api/v1/admin/users/:userId/clear-otp-lockout',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN'],
    summary: 'Clear active OTP brute-force lockout for an operator phone',
    tags: ['Admin'],
    params: adminUserIdParamsSchema,
    handler: async (ctx) =>
      clearManagedUserOtpLockout(ctx.platformDb, ctx.auth!, ctx.params.userId),
  }),

  route({
    method: 'POST',
    path: '/api/v1/admin/users/:userId/supervisor-pin',
    roles: ['SUPER_ADMIN', 'HARBOUR_ADMIN'],
    summary: 'Set or reset a supervisor PIN (stored as scrypt hash, audited)',
    tags: ['Admin'],
    params: adminUserIdParamsSchema,
    body: setSupervisorPinBodySchema,
    handler: async (ctx) =>
      setManagedUserSupervisorPin(
        ctx.platformDb,
        ctx.auth!,
        ctx.params.userId,
        ctx.body
      ),
  }),

  route({
    method: 'GET',
    path: '/api/v1/tenants',
    roles: ['SUPER_ADMIN'],
    summary: 'List all harbour tenants with lifecycle and SaaS billing status',
    tags: ['Tenancy'],
    handler: async (ctx) => listPlatformTenants(ctx.platformDb),
  }),

  route({
    method: 'POST',
    path: '/api/v1/tenants/:tenantId/suspend',
    roles: ['SUPER_ADMIN'],
    summary: 'Suspend a harbour tenant into read-only mode (audited)',
    tags: ['Tenancy'],
    params: adminTenantIdParamsSchema,
    body: tenantLifecycleReasonBodySchema,
    handler: async (ctx) =>
      suspendTenant(
        ctx.platformDb,
        ctx.auth!,
        ctx.params.tenantId,
        ctx.body.reason
      ),
  }),

  route({
    method: 'POST',
    path: '/api/v1/tenants/:tenantId/reactivate',
    roles: ['SUPER_ADMIN'],
    summary: 'Reactivate a suspended harbour tenant (audited)',
    tags: ['Tenancy'],
    params: adminTenantIdParamsSchema,
    body: tenantReactivateBodySchema,
    handler: async (ctx) =>
      reactivateTenant(
        ctx.platformDb,
        ctx.auth!,
        ctx.params.tenantId,
        ctx.body.reason
      ),
  }),

  route({
    method: 'POST',
    path: '/api/v1/tenants/:tenantId/offboard',
    roles: ['SUPER_ADMIN'],
    summary: 'Offboard a harbour tenant, lock writes, and return full data export',
    tags: ['Tenancy'],
    params: adminTenantIdParamsSchema,
    body: tenantLifecycleReasonBodySchema,
    handler: async (ctx) =>
      offboardTenantWithExport(
        ctx.platformDb,
        ctx.auth!,
        ctx.params.tenantId,
        ctx.body.reason
      ),
  }),

  route({
    method: 'GET',
    path: '/api/v1/tenants/:tenantId/export',
    roles: ['SUPER_ADMIN'],
    summary: 'Download full redacted JSON data export for a harbour tenant',
    tags: ['Tenancy'],
    params: adminTenantIdParamsSchema,
    handler: async (ctx) => {
      const bundle = await exportTenantDataBundle(
        ctx.platformDb,
        ctx.params.tenantId,
        ctx.auth!
      );
      const safeSlug = bundle.tenantSlug.replace(/[^a-z0-9_-]/gi, '-');
      const stamp = bundle.exportedAt.slice(0, 10);
      return {
        status: 200,
        body: bundle.payload,
        rawText: bundle.json,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="harbouros-export-${safeSlug}-${stamp}.json"`,
          'X-Export-SHA256': bundle.sha256,
        },
      };
    },
  }),
];
