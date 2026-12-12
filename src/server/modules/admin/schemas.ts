import { z } from 'zod';

const roleEnum = z.enum([
  'SUPER_ADMIN',
  'HARBOUR_ADMIN',
  'LICENSED_AUCTIONEER',
  'FISHERMAN_BOAT_OWNER',
  'WHOLESALE_BUYER',
  'WEIGHING_OPERATOR',
  'ACCOUNTANT',
  'AUTHORIZED_INSPECTOR',
]);

export const listAdminUsersQuerySchema = z.object({
  q: z.string().max(120).optional(),
  search: z.string().max(120).optional(),
  role: roleEnum.optional(),
  isActive: z
    .union([z.literal('true'), z.literal('false')])
    .optional(),
  tenantId: z.string().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const adminUserIdParamsSchema = z.object({
  userId: z.string().min(1).max(120),
});

export const updateAdminUserBodySchema = z.object({
  fullName: z.string().trim().min(2).max(120).optional(),
  role: roleEnum.optional(),
  entityRefId: z.string().trim().max(120).nullable().optional(),
  preferredLocale: z.enum(['en', 'ml']).optional(),
});

export const setUserStatusBodySchema = z.object({
  isActive: z.boolean(),
  reason: z.string().trim().min(3).max(400).optional(),
});

export const revokeUserSessionsBodySchema = z.object({
  reason: z.string().trim().min(3).max(400).optional(),
});

export const setSupervisorPinBodySchema = z.object({
  pin: z
    .string()
    .trim()
    .regex(/^[0-9]{4,12}$/, 'Supervisor PIN must be 4 to 12 digits'),
  reason: z.string().trim().min(3).max(400).optional(),
});

export const adminTenantIdParamsSchema = z.object({
  tenantId: z.string().min(1).max(120),
});

export const tenantLifecycleReasonBodySchema = z.object({
  reason: z.string().trim().min(4).max(500),
});

export const tenantReactivateBodySchema = z.object({
  reason: z.string().trim().min(3).max(500).optional(),
});
