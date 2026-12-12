import { route } from '@server/platform/http-route.ts';
import { publishHarbourRealtimeEvent } from '@server/modules/realtime/index.ts';
import { ALL_ROLES } from '@shared/contracts/rbac.ts';
import type { InspectionGrade } from '@shared/ids.ts';
import {
  AiAssistBodySchema,
  CorrectLotWeightBodySchema,
  CreateLotBodySchema,
  InspectLotBodySchema,
  ListLotsQuerySchema,
  ListOpenLotsQuerySchema,
  LotIdParamsSchema,
  ReprintLotSlipBodySchema,
  VerifyLotQrBodySchema,
  VoidLotBodySchema,
  WithdrawLotBodySchema,
} from './schemas.ts';
import {
  createAndTagLot,
  inspectLotQuality,
  listLotsKeyset,
  recordLotSlipReprint,
  verifyLotQrGatePass,
} from './service.ts';
import {
  correctLotWeight,
  listOpenLotsForBusinessDay,
  requestOrApproveLotVoid,
  withdrawLot,
} from './lifecycle.ts';

export interface CatchAssistFn {
  (params: {
    speciesNameEn: string;
    coreTempC: number;
    inspectorNotes: string;
  }): Promise<{
    available: boolean;
    suggestedSpeciesCode?: string;
    suggestedGrade?: 'A_EXPORT' | 'A_DOMESTIC' | 'B_PROCESS';
    confidenceNote?: string;
    advisoryDisclaimer: string;
  }>;
}

export function createLotsRoutes(runCatchAssist?: CatchAssistFn) {
  return [
    route({
      method: 'GET',
      path: '/api/v1/lots/open',
      roles: ALL_ROLES,
      summary:
        'List open lots for the current harbour business day (role-filtered server-side, keyset paginated up to 500/page)',
      tags: ['lots'],
      query: ListOpenLotsQuerySchema,
      handler: async (ctx) => {
        const page = await listOpenLotsForBusinessDay(ctx.db, ctx.auth!, ctx.query);
        return {
          status: 200,
          body: page,
          enableEtag: true,
        };
      },
    }),

    route({
      method: 'GET',
      path: '/api/v1/lots',
      roles: ALL_ROLES,
      summary: 'List weighed and auction lots (role-filtered server-side, keyset paginated)',
      tags: ['lots'],
      query: ListLotsQuerySchema,
      handler: async (ctx) => {
        const claims = ctx.auth!;
        const effectiveFishermanId =
          claims.role === 'FISHERMAN_BOAT_OWNER' && claims.entityRefId
            ? claims.entityRefId
            : ctx.query.fishermanId;
        const page = await listLotsKeyset(ctx.db, {
          tenantId: claims.tenantId,
          cursor: ctx.query.cursor,
          limit: ctx.query.limit,
          status: ctx.query.status,
          vesselId: ctx.query.vesselId,
          speciesId: ctx.query.speciesId,
          fishermanId: effectiveFishermanId,
          businessDate: ctx.query.businessDate,
          floorId: ctx.query.floorId,
        });
        return {
          status: 200,
          body: page,
          enableEtag: true,
        };
      },
    }),

    route({
      method: 'POST',
      path: '/api/v1/lots',
      roles: ['WEIGHING_OPERATOR', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
      summary:
        'Create and tag weighed lot (creates WEIGHED_PENDING_INSPECTION)',
      tags: ['lots'],
      body: CreateLotBodySchema,
      audit: 'LOT_WEIGHED_AND_TAGGED',
      handler: async (ctx) => {
        const created = await createAndTagLot(ctx.db, ctx.auth!, ctx.body);
        publishHarbourRealtimeEvent({
          db: ctx.rawDb,
          tenantId: ctx.auth!.tenantId,
          type: 'LOT_WEIGHED',
          targetId: created.lotId,
          actorName: ctx.auth!.fullName,
          summary: `New lot ${created.lotCode} weighed (${created.totalBoxes} boxes)`,
        });
        return {
          status: 201,
          body: created,
        };
      },
    }),

    route({
      method: 'POST',
      path: '/api/v1/lots/verify-qr',
      roles: ALL_ROLES,
      summary:
        'Cryptographically verify dockside lot tag / gate-pass HMAC-SHA256 QR signature and auction settlement release status',
      tags: ['lots'],
      body: VerifyLotQrBodySchema,
      audit: 'GATE_PASS_QR_VERIFIED',
      handler: async (ctx) => verifyLotQrGatePass(ctx.db, ctx.auth!, ctx.body),
    }),

    route({
      method: 'POST',
      path: '/api/v1/lots/:lotId/inspect',
      roles: ['AUTHORIZED_INSPECTOR', 'HARBOUR_ADMIN'],
      summary:
        'Perform Section 21 organoleptic & core temperature quality inspection',
      tags: ['lots'],
      params: LotIdParamsSchema,
      body: InspectLotBodySchema,
      audit: 'QUALITY_INSPECTION_S21',
      handler: async (ctx) => {
        const grade = (ctx.body.grade ??
          ctx.body.inspectionGrade)! as InspectionGrade;
        const result = await inspectLotQuality(ctx.db, ctx.auth!, ctx.params.lotId, {
          grade,
          coreTempC: ctx.body.coreTempC,
          notes: ctx.body.notes,
          overrideReason: ctx.body.overrideReason,
        });
        publishHarbourRealtimeEvent({
          db: ctx.rawDb,
          tenantId: ctx.auth!.tenantId,
          type: 'LOT_INSPECTED',
          targetId: ctx.params.lotId,
          actorName: ctx.auth!.fullName,
          summary: `Quality inspection recorded (${grade}) for lot ${ctx.params.lotId}`,
        });
        return result;
      },
    }),

    route({
      method: 'POST',
      path: '/api/v1/lots/:lotId/void',
      roles: ['WEIGHING_OPERATOR', 'AUTHORIZED_INSPECTOR', 'LICENSED_AUCTIONEER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
      summary:
        'Two-person lot VOID flow for weighing errors prior to any sale allocation (Key 1 request -> Key 2 approve)',
      tags: ['lots'],
      params: LotIdParamsSchema,
      body: VoidLotBodySchema,
      audit: 'LOT_VOIDED',
      handler: async (ctx) => {
        const result = await requestOrApproveLotVoid(
          ctx.db,
          ctx.auth!,
          ctx.params.lotId,
          ctx.body.reason
        );
        if (result.status === 'VOIDED') {
          publishHarbourRealtimeEvent({
            db: ctx.rawDb,
            tenantId: ctx.auth!.tenantId,
            type: 'AUCTION_BLOCK_UPDATED',
            targetId: result.lotId,
            actorName: ctx.auth!.fullName,
            summary: `Lot ${result.lotCode} VOIDED (two-person approved): ${result.reason}`,
          });
        }
        return {
          status: result.status === 'PENDING_SECOND_APPROVAL' ? 202 : 200,
          body: result,
        };
      },
    }),

    route({
      method: 'POST',
      path: '/api/v1/lots/:lotId/withdraw',
      roles: ['FISHERMAN_BOAT_OWNER', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
      summary: 'Withdraw an unallocated lot from auction (fisher or harbour admin)',
      tags: ['lots'],
      params: LotIdParamsSchema,
      body: WithdrawLotBodySchema,
      audit: 'LOT_WITHDRAWN',
      handler: async (ctx) => {
        const result = await withdrawLot(
          ctx.db,
          ctx.auth!,
          ctx.params.lotId,
          ctx.body.reason
        );
        publishHarbourRealtimeEvent({
          db: ctx.rawDb,
          tenantId: ctx.auth!.tenantId,
          type: 'AUCTION_BLOCK_UPDATED',
          targetId: result.lotId,
          actorName: ctx.auth!.fullName,
          summary: `Lot ${result.lotCode} WITHDRAWN: ${result.reason}`,
        });
        return result;
      },
    }),

    route({
      method: 'PATCH',
      path: '/api/v1/lots/:lotId/weight',
      roles: ['WEIGHING_OPERATOR', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
      summary:
        'Audited lot weight / box correction (blocked after any sale allocation; re-signs dockside QR)',
      tags: ['lots'],
      params: LotIdParamsSchema,
      body: CorrectLotWeightBodySchema,
      audit: 'LOT_WEIGHT_CORRECTED',
      handler: async (ctx) => {
        const result = await correctLotWeight(
          ctx.db,
          ctx.auth!,
          ctx.params.lotId,
          ctx.body
        );
        publishHarbourRealtimeEvent({
          db: ctx.rawDb,
          tenantId: ctx.auth!.tenantId,
          type: 'LOT_WEIGHED',
          targetId: result.lotId,
          actorName: ctx.auth!.fullName,
          summary: `Lot ${result.lotCode} weight corrected to ${result.netGrams}g (${result.totalBoxes} boxes)`,
        });
        return result;
      },
    }),

    route({
      method: 'POST',
      path: '/api/v1/lots/:lotId/ai-assist',
      roles: ['AUTHORIZED_INSPECTOR', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
      summary:
        'Optional advisory catch quality AI assist (ADR-009: never auto-grades)',
      tags: ['lots'],
      params: LotIdParamsSchema,
      body: AiAssistBodySchema,
      handler: async (ctx) => {
        const speciesNameEn = String(ctx.body.speciesNameEn ?? 'Marine Catch');
        const coreTempC = Number(ctx.body.coreTempC ?? 2.0);
        const inspectorNotes = String(ctx.body.inspectorNotes ?? '');
        if (!runCatchAssist) {
          return {
            available: false,
            advisoryDisclaimer:
              'AI suggestion — inspector must confirm (ADR-009). Status: UNAVAILABLE.',
          };
        }
        return runCatchAssist({
          speciesNameEn,
          coreTempC,
          inspectorNotes,
        });
      },
    }),

    route({
      method: 'POST',
      path: '/api/v1/lots/:lotId/reprint',
      roles: [
        'WEIGHING_OPERATOR',
        'LICENSED_AUCTIONEER',
        'ACCOUNTANT',
        'HARBOUR_ADMIN',
        'SUPER_ADMIN',
      ],
      summary:
        'Audit and authorize dockside slip reprint with REPRINT (or VOID — REPRINT) watermark',
      tags: ['lots'],
      params: LotIdParamsSchema,
      body: ReprintLotSlipBodySchema,
      audit: 'LOT_SLIP_REPRINTED',
      handler: async (ctx) =>
        recordLotSlipReprint(ctx.db, ctx.auth!, ctx.params.lotId, ctx.body),
    }),
  ];
}
