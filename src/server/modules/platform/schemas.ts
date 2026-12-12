import { z } from 'zod';
import { KeysetQuerySchema } from '@server/platform/pagination.ts';

export const ListAuditLogsQuerySchema = KeysetQuerySchema;

export const EngineeringProofParamsSchema = z.object({
  proofKind: z.enum([
    'concurrency-race',
    'tamper-attempt',
    'rls-isolation',
    'fencing-guard',
    'auction-rush',
  ]),
});
