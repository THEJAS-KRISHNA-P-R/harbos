import { route } from '@server/platform/http-route.ts';
import { ALL_ROLES } from '@shared/contracts/rbac.ts';
import {
  ReportParamsSchema,
  ReportQuerySchema,
  ShadowDiffBodySchema,
  TrawlBanQuerySchema,
  UpsertTrawlBanBodySchema,
} from './schemas.ts';
import {
  computeShadowPilotDiff,
  escapeRfc4180CsvCell,
  formatCsvRowLine,
  generateHarbourReport,
} from './service.ts';
import {
  buildSignedAuditArchiveSnapshot,
  getTenantTrawlBanStatus,
  saveTrawlBanWindow,
} from './governance.ts';

export const reportsRoutes = [
  route({
    method: 'GET',
    path: '/api/v1/reports/:reportType',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary:
      'Generate statutory Section 22 & financial reports (business-date bounded <=92d, paginated JSON or streamed RFC 4180 CSV)',
    tags: ['reports'],
    params: ReportParamsSchema,
    query: ReportQuerySchema,
    useReadReplica: true,
    handler: async (ctx) => {
      const isCsv = ctx.query.format === 'csv';
      const report = await generateHarbourReport(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        reportType: ctx.params.reportType,
        from: ctx.query.from,
        to: ctx.query.to,
        fishermanId: ctx.query.fishermanId,
        page: ctx.query.page,
        pageSize: ctx.query.pageSize,
        unpagedForStream: isCsv,
      });

      if (isCsv) {
        ctx.res.status(200);
        ctx.res.type('text/csv; charset=utf-8');
        ctx.res.setHeader(
          'Content-Disposition',
          `attachment; filename="harbouros-${ctx.params.reportType}-${report.dateRange.fromDate}-to-${report.dateRange.toDate}.csv"`
        );
        ctx.res.setHeader('X-Report-Business-Range', `${report.dateRange.fromDate}..${report.dateRange.toDate}`);
        ctx.res.write(`${report.headers.map((h) => escapeRfc4180CsvCell(h)).join(',')}\n`);
        for (let i = 0; i < report.rows.length; i += 1) {
          const line = formatCsvRowLine(report.headers, report.rows[i]!);
          ctx.res.write(i < report.rows.length - 1 ? `${line}\n` : line);
        }
        ctx.res.end();
        return { status: 200, body: {} };
      }

      return report;
    },
  }),

  route({
    method: 'POST',
    path: '/api/v1/reports/shadow-diff',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary:
      'Compare paper-register daily totals CSV against HarbourOS sale allocations (0-paise divergence check)',
    tags: ['reports'],
    body: ShadowDiffBodySchema,
    useReadReplica: true,
    handler: async (ctx) =>
      computeShadowPilotDiff(ctx.db, ctx.auth!.tenantId, ctx.body.csvText),
  }),

  route({
    method: 'GET',
    path: '/api/v1/governance/trawl-ban',
    roles: ALL_ROLES,
    summary: 'Fetch Kerala seasonal monsoon trawl-ban calendar windows and active status for this harbour',
    tags: ['reports'],
    query: TrawlBanQuerySchema,
    useReadReplica: true,
    handler: async (ctx) =>
      getTenantTrawlBanStatus(ctx.db, ctx.auth!.tenantId, ctx.query.asOfDate),
  }),

  route({
    method: 'POST',
    path: '/api/v1/governance/trawl-ban',
    roles: ['HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Create or update a seasonal monsoon trawl-ban governance window',
    tags: ['reports'],
    body: UpsertTrawlBanBodySchema,
    audit: 'TRAWL_BAN_WINDOW_UPDATED',
    handler: async (ctx) => {
      const saved = await saveTrawlBanWindow(ctx.db, {
        tenantId: ctx.auth!.tenantId,
        actorUserId: ctx.auth!.sub,
        actorRole: ctx.auth!.role,
        windowId: ctx.body.windowId,
        seasonLabel: ctx.body.seasonLabel,
        startsOn: ctx.body.startsOn,
        endsOn: ctx.body.endsOn,
        exemptVesselClasses: ctx.body.exemptVesselClasses,
        advisoryNote: ctx.body.advisoryNote,
        isActive: ctx.body.isActive,
      });
      return {
        status: 201,
        body: saved,
      };
    },
  }),

  route({
    method: 'GET',
    path: '/api/v1/governance/audit-archive',
    roles: ['ACCOUNTANT', 'HARBOUR_ADMIN', 'SUPER_ADMIN'],
    summary: 'Export HMAC-SHA256 signed ledger & audit archive snapshot for off-site object storage',
    tags: ['reports'],
    useReadReplica: true,
    handler: async (ctx) =>
      buildSignedAuditArchiveSnapshot(ctx.db, ctx.auth!.tenantId),
  }),
];
