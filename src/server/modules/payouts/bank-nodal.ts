import crypto from 'node:crypto';
import { withTenant, type DbPort } from '@server/ports/db.ts';
import { config } from '@server/config.ts';
import { AppError } from '@server/platform/errors.ts';
import { computeCanonicalRequestHash, executeWithDbIdempotency } from '@server/platform/idempotency.ts';
import { getBankNodalWebhookPort } from '@server/platform/providers.ts';
import { DEMO_TENANT_ID } from '@server/platform/seed.ts';
import { invalidateLedgerAuditSqlLruCache } from '@server/modules/ledger/index.ts';
import {
  HARBOUROS_SDK_VERSION,
  type BankNodalWebhookPayload,
} from '@shared/sdk/harbouros-sdk.ts';
import { reconcilePayoutBatchItemsInTx } from './lifecycle.ts';
import { listTenantPayoutBatchesInTx } from './repo.ts';
import { executeRobustBulkUtrReconcile, type ReconciledBatchSummary } from './service.ts';

export async function handleBankNodalWebhook(
  db: DbPort,
  params: {
    rawBodyText: string;
    rawBody: Record<string, unknown>;
    signatureHeader: string;
    timestampHeader: string;
    idempotencyKeyHeader?: string | undefined;
    demoMode?: boolean | undefined;
  }
) {
  const body = params.rawBody ?? {};
  const isDemoSandbox =
    config.NODE_ENV !== 'production' && (params.demoMode ?? config.DEMO_MODE);

  if (!isDemoSandbox && body.simulateSigned) {
    throw new AppError('NOT_FOUND', 'Webhook simulation is disabled outside demo mode', 404);
  }

  const nodalPort = getBankNodalWebhookPort();
  const parsed = nodalPort.parseSettlementEvent(body);
  const tenantId = (parsed.tenantId || (isDemoSandbox ? DEMO_TENANT_ID : '')).trim();
  if (!tenantId) {
    throw new AppError('WEBHOOK_SIGNATURE_INVALID', 'Missing tenantId or valid webhook signature', 401);
  }

  let effectiveRawText = params.rawBodyText;
  let signatureHeader = params.signatureHeader;
  let timestampHeader = params.timestampHeader;
  let effectiveParsed = parsed;

  if (!isDemoSandbox || !body.simulateSigned) {
    const check = nodalPort.verifyWebhookSignature({
      rawBody: effectiveRawText,
      signatureHeader,
      timestampHeader,
      webhookSecret: config.BANK_NODAL_WEBHOOK_SECRET,
    });
    if (!check.valid) {
      throw new AppError('WEBHOOK_SIGNATURE_INVALID', check.reason, 401);
    }
  }

  return withTenant(db, tenantId, async (tenantTx) => {
    if (isDemoSandbox && body.simulateSigned) {
      let settlements = Array.isArray(body.settlements) ? body.settlements : [];
      if (settlements.length === 0) {
        const pendingRows = await listTenantPayoutBatchesInTx(tenantTx, tenantId);
        settlements = pendingRows.map((b, idx) => ({
          batchCodeOrId: b.batch_code,
          bankUtr: `FDRL2611099988${String(idx + 10).padStart(2, '0')}`,
          channel: 'ISO20022_CAMT054' as const,
        }));
      }
      const demoPayload: BankNodalWebhookPayload = {
        eventId: effectiveParsed.eventId || `EVT-NODAL-${crypto.randomUUID()}`,
        bankCode: effectiveParsed.bankCode || 'HMS-NODAL-GATEWAY',
        tenantId,
        timestampSec: effectiveParsed.timestampSec,
        settlements: settlements as BankNodalWebhookPayload['settlements'],
      };
      effectiveRawText = JSON.stringify(demoPayload);
      timestampHeader = String(demoPayload.timestampSec);
      const mac = crypto
        .createHmac('sha256', config.BANK_NODAL_WEBHOOK_SECRET)
        .update(`${timestampHeader}.${effectiveRawText}`, 'utf8')
        .digest('hex');
      signatureHeader = `v1=${mac}`;
      effectiveParsed = nodalPort.parseSettlementEvent(
        demoPayload as unknown as Record<string, unknown>
      );
      const demoVerify = nodalPort.verifyWebhookSignature({
        rawBody: effectiveRawText,
        signatureHeader,
        timestampHeader,
        webhookSecret: config.BANK_NODAL_WEBHOOK_SECRET,
      });
      if (!demoVerify.valid) {
        throw new AppError('WEBHOOK_SIGNATURE_INVALID', demoVerify.reason, 401);
      }
    }

    const eventId = effectiveParsed.eventId || `EVT-NODAL-${crypto.randomUUID()}`;
    const bankCode = effectiveParsed.bankCode || 'ISO20022-NODAL';
    const idempotencyKey = String(params.idempotencyKeyHeader || `${tenantId}:${eventId}`).trim();
    const requestHash = computeCanonicalRequestHash(effectiveParsed);

    const idemRes = await executeWithDbIdempotency<Record<string, unknown>>(
      tenantTx,
      { tenantId, scope: 'BANK_NODAL_WEBHOOK', key: idempotencyKey, requestHash },
      async () => {
        const itemEntriesByBatch = new Map<
          string,
          Array<{ itemId: string; status: 'PAID' | 'FAILED' | 'RETURNED'; bankUtr?: string; reason?: string }>
        >();
        const batchLevelEntries: Array<{ batchCodeOrId: string; bankUtr: string }> = [];

        for (const e of effectiveParsed.entries) {
          if (e.itemId) {
            const list = itemEntriesByBatch.get(e.batchCodeOrId) ?? [];
            list.push({
              itemId: e.itemId,
              status: e.outcome,
              ...(e.bankUtr ? { bankUtr: e.bankUtr } : {}),
              ...(e.reason ? { reason: e.reason } : {}),
            });
            itemEntriesByBatch.set(e.batchCodeOrId, list);
          } else if (e.bankUtr) {
            batchLevelEntries.push({ batchCodeOrId: e.batchCodeOrId, bankUtr: e.bankUtr });
          }
        }

        const itemReconciledBatches: Array<Record<string, unknown>> = [];
        for (const [batchRef, items] of itemEntriesByBatch.entries()) {
          const res = await reconcilePayoutBatchItemsInTx(tenantTx, {
            tenantId,
            actorUserId: 'SYSTEM-WEBHOOK',
            actorRole: 'ACCOUNTANT',
            actorFullName: `${bankCode} Nodal Gateway (Webhook)`,
            batchId: batchRef,
            items,
          });
          itemReconciledBatches.push(res);
        }

        let batchReconciledCount = 0;
        let reconciledSummaries: ReadonlyArray<ReconciledBatchSummary> = [];
        let auditId = `AUD-WHK-${crypto.randomUUID()}`;

        if (batchLevelEntries.length > 0) {
          const batchesRows = await listTenantPayoutBatchesInTx(tenantTx, tenantId);
          const matchedItems: Array<{ batchId: string; bankUtr: string }> = [];
          for (const s of batchLevelEntries) {
            const ref = s.batchCodeOrId.trim().toUpperCase();
            const found = batchesRows.find(
              (b) => b.batch_code.toUpperCase() === ref || b.batch_id.toUpperCase() === ref
            );
            if (found) matchedItems.push({ batchId: found.batch_id, bankUtr: s.bankUtr });
          }
          if (matchedItems.length > 0) {
            const bulkRes = await executeRobustBulkUtrReconcile(tenantTx, {
              tenantId,
              actorUserId: 'SYSTEM-WEBHOOK',
              actorRole: 'ACCOUNTANT',
              actorFullName: `${bankCode} Nodal Gateway (Webhook)`,
              headerIdempotencyKey: `${idempotencyKey}:bulk`,
              rawBody: {
                items: matchedItems,
                sourceLabel: `${bankCode} ISO 20022 Webhook (${eventId})`,
                totalRowsParsed: batchLevelEntries.length,
                invalidOrUnmatchedCount: batchLevelEntries.length - matchedItems.length,
              },
            });
            batchReconciledCount = bulkRes.reconciledCount;
            reconciledSummaries = bulkRes.reconciled;
            auditId = bulkRes.auditId;
          }
        }

        invalidateLedgerAuditSqlLruCache(tenantId);

        return {
          status: 200,
          body: {
            webhookStatus: 'VERIFIED_AND_PROCESSED',
            sdkVersion: HARBOUROS_SDK_VERSION,
            idempotentReplay: false,
            eventId,
            bankCode,
            signatureVerified: true,
            timestampDriftSec: Math.abs(Math.floor(Date.now() / 1000) - effectiveParsed.timestampSec),
            reconciledCount: batchReconciledCount + itemReconciledBatches.length,
            auditId,
            reconciled: reconciledSummaries,
            itemReconciledBatches,
          },
        };
      }
    );

    return idemRes.body;
  });
}
