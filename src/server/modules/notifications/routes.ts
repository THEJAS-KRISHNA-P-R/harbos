import { route } from '@server/platform/http-route.ts';
import {
  OutboxEventParamsSchema,
  OutboxQuerySchema,
  ProcessOutboxBodySchema,
} from './schemas.ts';
import {
  countTenantOutboxStatuses,
  getOutboxDeadLetterTotal,
  listTenantOutboxEvents,
  processTenantOutboxNow,
  requeueTenantOutboxEvent,
} from './service.ts';

export const notificationsRoutes = [
  route({
    method: 'GET',
    path: '/api/v1/notifications/outbox',
    roles: ['HARBOUR_ADMIN', 'ACCOUNTANT', 'SUPER_ADMIN'],
    summary: 'List transactional SMS/WhatsApp outbox events and DB status counts for the caller tenant',
    tags: ['notifications'],
    query: OutboxQuerySchema,
    handler: async (ctx) => {
      const [events, statusCounts] = await Promise.all([
        listTenantOutboxEvents(ctx.db, ctx.auth!.tenantId, ctx.query.limit),
        countTenantOutboxStatuses(ctx.db, ctx.auth!.tenantId),
      ]);
      return {
        tenantId: ctx.auth!.tenantId,
        deadLetterTotal: Math.max(getOutboxDeadLetterTotal(), statusCounts.deadLetter),
        statusCounts,
        events,
      };
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/notifications/outbox/:eventId/requeue',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Reset a DEAD_LETTER or failed outbox notification event back to PENDING for immediate redelivery',
    tags: ['notifications'],
    params: OutboxEventParamsSchema,
    audit: 'OUTBOX_EVENT_REQUEUED',
    handler: async (ctx) =>
      requeueTenantOutboxEvent(ctx.db, ctx.auth!, ctx.params.eventId),
  }),

  route({
    method: 'POST',
    path: '/api/v1/notifications/outbox/process',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Drain pending transactional outbox notifications for the caller tenant using FOR UPDATE SKIP LOCKED',
    tags: ['notifications'],
    body: ProcessOutboxBodySchema,
    handler: async (ctx) =>
      processTenantOutboxNow(
        ctx.platformDb,
        ctx.auth!.tenantId,
        ctx.body.batchLimit
      ),
  }),
];
