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
