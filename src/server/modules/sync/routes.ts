import { route } from '@server/platform/http-route.ts';
import { SyncCommandsBodySchema } from './schemas.ts';
import { processSyncCommands } from './service.ts';

export const syncRoutes = [
  route({
    method: 'POST',
    path: '/api/v1/sync/commands',
    roles: [
      'WEIGHING_OPERATOR',
      'AUTHORIZED_INSPECTOR',
      'LICENSED_AUCTIONEER',
      'HARBOUR_ADMIN',
      'SUPER_ADMIN',
    ],
    summary:
      'Apply offline tablet sync commands (CREATE_LOT, INSPECT_LOT, ALLOCATE_SALE) with per-command SAVEPOINT conflict quarantine',
    tags: ['sync'],
    body: SyncCommandsBodySchema,
    audit: 'LOT_SYNCED_PENDING_INSPECTION',
    handler: async (ctx) =>
      processSyncCommands(
        ctx.db,
        ctx.auth!,
        Array.isArray(ctx.body.commands) ? ctx.body.commands : []
      ),
  }),
];
