import { z } from 'zod';

export const OutboxQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});

export const OutboxEventParamsSchema = z.object({
  eventId: z.string().min(1),
});

export const ProcessOutboxBodySchema = z.object({
  batchLimit: z.number().int().min(1).max(100).optional().default(25),
});

export const NotificationTemplateIdParamsSchema = z.object({
  templateId: z.string().min(1).max(120),
});

export const UpsertNotificationTemplateBodySchema = z.object({
  templateCode: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[A-Z0-9_]+$/, 'templateCode must be UPPER_SNAKE_CASE'),
  channel: z.enum(['SMS', 'WHATSAPP']).default('SMS'),
  locale: z.enum(['en', 'ml']).default('en'),
  dltTemplateId: z.string().trim().min(4).max(80),
  senderId: z.string().trim().min(3).max(16).default('HRBROS'),
  bodyTemplate: z.string().trim().min(4).max(1000),
  variables: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
  isUnicode: z.boolean().optional(),
  isActive: z.boolean().optional().default(true),
});
