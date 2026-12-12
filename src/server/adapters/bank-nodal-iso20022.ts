import crypto from 'node:crypto';
import type {
  BankNodalWebhookPort,
  ParsedBankNodalSettlementEntry,
  ParsedBankNodalWebhookEvent,
} from '@server/platform/ports.ts';

export function signIso20022BankNodalRawBody(params: {
  rawBody: string;
  timestampSec: number;
  webhookSecret: string;
}): { signatureHeader: string; timestampHeader: string } {
  const timestampHeader = String(params.timestampSec);
  const mac = crypto
    .createHmac('sha256', params.webhookSecret)
    .update(`${timestampHeader}.${params.rawBody}`, 'utf8')
    .digest('hex');
  return {
    signatureHeader: `v1=${mac}`,
    timestampHeader,
  };
}

/**
 * Real ISO 20022 camt.054 / nodal settlement webhook adapter.
 * Uses dedicated BANK_NODAL_WEBHOOK_SECRET (never QR_HMAC_SECRET or PAYMENTS_WEBHOOK_SECRET).
 */
export class Iso20022BankNodalAdapter implements BankNodalWebhookPort {
  verifyWebhookSignature(params: {
    rawBody: string;
    signatureHeader: string;
    timestampHeader: string;
    webhookSecret: string;
    nowSec?: number;
    maxSkewSec?: number;
  }): { valid: boolean; reason: string } {
    const sig = params.signatureHeader.trim();
    const tsRaw = params.timestampHeader.trim();
    if (!sig.startsWith('v1=') || !tsRaw) {
      return { valid: false, reason: 'Missing v1 bank-nodal webhook signature or timestamp header' };
    }
    const tsNum = Number(tsRaw);
    const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
    const maxSkewSec = params.maxSkewSec ?? 300;
    if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > maxSkewSec) {
      return { valid: false, reason: 'Bank-nodal webhook timestamp outside permitted replay window' };
    }
    if (!params.webhookSecret || params.webhookSecret.length < 16) {
      return { valid: false, reason: 'BANK_NODAL_WEBHOOK_SECRET is not configured' };
    }

    const expected = signIso20022BankNodalRawBody({
      rawBody: params.rawBody,
      timestampSec: tsNum,
      webhookSecret: params.webhookSecret,
    }).signatureHeader;

    const sigBuf = Buffer.from(sig, 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { valid: false, reason: 'Invalid bank-nodal HMAC-SHA256 webhook signature' };
    }
    return { valid: true, reason: 'OK' };
  }

  parseSettlementEvent(
    rawPayload: Record<string, unknown>
  ): ParsedBankNodalWebhookEvent {
    // Format 1: Standard ISO 20022 camt.054 JSON envelope (`BkToCstmrDbtCdtNtfctn`)
    const doc = rawPayload.BkToCstmrDbtCdtNtfctn as Record<string, unknown> | undefined;
    if (doc && typeof doc === 'object') {
      const grpHdr = (doc.GrpHdr ?? {}) as Record<string, unknown>;
      const eventId = String(grpHdr.MsgId ?? rawPayload.eventId ?? '').trim();
      const bankCode = String(
        (grpHdr.MsgRcpt as Record<string, unknown> | undefined)?.Nm ??
          rawPayload.bankCode ??
          'ISO20022-NODAL'
      )
        .trim()
        .toUpperCase();
      const tenantId = rawPayload.tenantId ? String(rawPayload.tenantId).trim() : null;
      const timestampSec =
        typeof rawPayload.timestampSec === 'number' && rawPayload.timestampSec > 0
          ? rawPayload.timestampSec
          : Math.floor(Date.now() / 1000);

      const ntfctns = Array.isArray(doc.Ntfctn) ? doc.Ntfctn : [];
      const entries: ParsedBankNodalSettlementEntry[] = [];
      for (const ntf of ntfctns) {
        const ntryList = Array.isArray((ntf as Record<string, unknown>)?.Ntry)
          ? ((ntf as Record<string, unknown>).Ntry as Array<Record<string, unknown>>)
          : [];
        for (const ntry of ntryList) {
          const batchCodeOrId = String(ntry.AcctSvcrRef ?? ntry.NtryRef ?? '').trim();
          const itemId = ntry.EndToEndId ? String(ntry.EndToEndId).trim() : null;
          const bankUtr = ntry.Utr ? String(ntry.Utr).trim().toUpperCase() : null;
          const rawSts = String(ntry.Sts ?? 'BOOK').trim().toUpperCase();
          const outcome: ParsedBankNodalSettlementEntry['outcome'] =
            rawSts === 'RJCT' || rawSts === 'FAIL'
              ? 'FAILED'
              : rawSts === 'RTRN' || rawSts === 'RETURNED'
                ? 'RETURNED'
                : 'PAID';
          const rawAmt = (ntry.Amt as Record<string, unknown> | undefined)?.value ?? ntry.amountPaise;
          let amountPaise: bigint | null = null;
          if (rawAmt !== undefined && rawAmt !== null && String(rawAmt).trim() !== '') {
            try {
              amountPaise = BigInt(String(rawAmt).trim());
            } catch {
              amountPaise = null;
            }
          }
          const reason = ntry.AddtlNtryInf ? String(ntry.AddtlNtryInf).trim() : null;
          if (batchCodeOrId) {
            entries.push({ batchCodeOrId, itemId, outcome, bankUtr, amountPaise, reason });
          }
        }
      }
      return { eventId, bankCode, tenantId, timestampSec, entries };
    }

    // Format 2: Structured bank settlement JSON payload (`settlements[]`)
    const eventId = String(rawPayload.eventId ?? '').trim();
    const bankCode = String(rawPayload.bankCode ?? 'HMS-NODAL-GATEWAY').trim().toUpperCase();
    const tenantId = rawPayload.tenantId ? String(rawPayload.tenantId).trim() : null;
    const timestampSec =
      typeof rawPayload.timestampSec === 'number' && rawPayload.timestampSec > 0
        ? rawPayload.timestampSec
        : Math.floor(Date.now() / 1000);
    const rawSettlements = Array.isArray(rawPayload.settlements)
      ? (rawPayload.settlements as Array<Record<string, unknown>>)
      : [];

    const entries: ParsedBankNodalSettlementEntry[] = [];
    for (const row of rawSettlements) {
      const batchCodeOrId = String(row.batchCodeOrId ?? row.batchCode ?? row.batchId ?? '').trim();
      if (!batchCodeOrId) continue;
      const itemId = row.itemId ? String(row.itemId).trim() : null;
      const rawOutcome = String(row.outcome ?? row.status ?? 'PAID').trim().toUpperCase();
      const outcome: ParsedBankNodalSettlementEntry['outcome'] =
        rawOutcome === 'FAILED'
          ? 'FAILED'
          : rawOutcome === 'RETURNED'
            ? 'RETURNED'
            : 'PAID';
      const bankUtr = row.bankUtr ? String(row.bankUtr).trim().toUpperCase() : null;
      const reason = row.reason ? String(row.reason).trim() : null;
      let amountPaise: bigint | null = null;
      if (row.amountPaise !== undefined && row.amountPaise !== null) {
        try {
          amountPaise = BigInt(String(row.amountPaise).trim());
        } catch {
          amountPaise = null;
        }
      }
      entries.push({ batchCodeOrId, itemId, outcome, bankUtr, amountPaise, reason });
    }

    return { eventId, bankCode, tenantId, timestampSec, entries };
  }
}
