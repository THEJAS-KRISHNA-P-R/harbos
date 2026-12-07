import crypto from 'node:crypto';
import type { Express, Request, Response, NextFunction } from 'express';
import type { DbPort } from '@server/ports/db.ts';
import { AppError } from '@server/platform/errors.ts';
import {
  resolveUserActiveStatusForAuth,
  verifyAccessJwt,
} from '@server/platform/auth.ts';
import {
  ensurePgRealtimeBridge,
  formatSseFrame,
  replayTenantRealtimeEventsSince,
  subscribeTenantRealtimeEvents,
  type HarbourRealtimeEvent,
} from './hub.ts';

type FlushableResponse = Response & { flush?: () => void };

export function mountRealtimeStreamRoute(app: Express, db: DbPort): void {
  ensurePgRealtimeBridge(db);

  app.get(
    '/api/v1/events/stream',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const header = req.headers.authorization;
        if (!header || !header.startsWith('Bearer ')) {
          throw new AppError('UNAUTHORIZED', 'Missing Bearer access token', 401);
        }

        const token = header.slice('Bearer '.length).trim();
        const claims = await verifyAccessJwt(token);

        const userStatus = await resolveUserActiveStatusForAuth(
          db,
          claims.tenantId,
          claims.sub
        );
        if (userStatus.exists && !userStatus.isActive) {
          throw new AppError('UNAUTHORIZED', 'Operator account is deactivated', 401);
        }

        const rawLastEventId =
          (typeof req.headers['last-event-id'] === 'string'
            ? req.headers['last-event-id']
            : typeof req.query.lastEventId === 'string'
              ? req.query.lastEventId
              : ''
          ).trim();

        const missedEvents = rawLastEventId
          ? await replayTenantRealtimeEventsSince(db, claims.tenantId, rawLastEventId, 100)
          : [];

        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        const flushable = res as FlushableResponse;
        const writeFrame = (frame: string): void => {
          if (res.writableEnded || res.destroyed) return;
          res.write(frame);
          flushable.flush?.();
        };

        const connectedEvent: HarbourRealtimeEvent = {
          eventId: `EVT-${crypto.randomUUID().slice(0, 12)}`,
          type: 'CONNECTED',
          tenantId: claims.tenantId,
          summary:
            missedEvents.length > 0
              ? `Live harbour synchronization active (replayed ${missedEvents.length} missed events)`
              : 'Live harbour synchronization active',
          emittedAt: new Date().toISOString(),
        };
        writeFrame(formatSseFrame(connectedEvent));

        for (const ev of missedEvents) {
          writeFrame(formatSseFrame(ev));
        }

        const unsubscribe = subscribeTenantRealtimeEvents(claims.tenantId, (ev) => {
          writeFrame(formatSseFrame(ev));
        });

        const heartbeatTimer = setInterval(() => {
          writeFrame(`: keepalive ${Date.now()}\n\n`);
        }, 25_000);

        const cleanup = (): void => {
          clearInterval(heartbeatTimer);
          unsubscribe();
        };

        req.on('close', cleanup);
        res.on('close', cleanup);
        res.on('error', cleanup);
      } catch (err) {
        next(err);
      }
    }
  );
}
