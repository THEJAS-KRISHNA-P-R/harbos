import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { createApiApp } from '../../src/server/app.ts';
import { signAccessJwt, verifySupervisorPin } from '../../src/server/platform/auth.ts';
import { processOutboxBatchOnce } from '../../src/server/modules/notifications/index.ts';
import { exportTenantDataBundle } from '../../src/server/modules/admin/index.ts';
import type { SmsDispatchInput, SmsPort } from '../../src/server/ports/sms.ts';
import { bootstrapTestDatabase } from '../helpers/pg-bootstrap.ts';
import { createIsolatedTenant } from '../helpers/fixtures.ts';

test('Phase 4 Operations — Operator/Tenant Lifecycle, DLT Templates, GST Engine & Mode A SaaS Billing', async (t) => {
  const { db, platformDb, close } = await bootstrapTestDatabase();
  const app = createApiApp(db, undefined, platformDb);
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await close();
  });

  async function req(
    method: string,
    routePath: string,
    opts?: { token?: string; body?: unknown; headers?: Record<string, string> }
  ) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(opts?.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts?.headers ?? {}),
    };
    const res = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers,
      ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, buf, json, headers: res.headers };
  }

  const fixture = await createIsolatedTenant(platformDb, 'p4');
  const otherFixture = await createIsolatedTenant(platformDb, 'p4other');

  // Seed GST metadata on fixture tenant + a second out-of-state buyer (Karnataka 29)
  await platformDb.query(
    `UPDATE core.tenants
     SET gstin = '32AAATM1204F1Z2',
         state_code = '32',
         legal_name = 'Phase 4 Harbour Management Society',
         registered_address = 'Phase 4 Harbour Road, Kochi, Kerala 683515'
     WHERE tenant_id = $1`,
    [fixture.tenantId]
  );

  // Create a SUPER_ADMIN user on the fixture tenant for platform operations & escalation tests
  const superAdminId = `USR-SA-${crypto.randomUUID().slice(0, 8)}`;
  const superAdminPhone = `+9198${String(Math.floor(10000000 + Math.random() * 89999999))}`;
  await platformDb.query(
    `INSERT INTO core.users (user_id, tenant_id, phone_e164, role, full_name, preferred_locale, is_active)
     VALUES ($1, $2, $3, 'SUPER_ADMIN', 'Platform Super Admin P4', 'en', true)`,
    [superAdminId, fixture.tenantId, superAdminPhone]
  );

  const adminUser = fixture.users.find((u) => u.role === 'HARBOUR_ADMIN')!;
  const weigherUser = fixture.users.find((u) => u.role === 'WEIGHING_OPERATOR')!;
  const buyerUser = fixture.users.find((u) => u.role === 'WHOLESALE_BUYER')!;
  const accountantUser = fixture.users.find((u) => u.role === 'ACCOUNTANT')!;
  const otherBuyerUser = otherFixture.users.find((u) => u.role === 'WHOLESALE_BUYER')!;

  const signFor = (
    u: {
      userId: string;
      role: string;
      fullName: string;
      phoneE164: string;
      entityRefId?: string | null;
    },
    tenantId = fixture.tenantId
  ) =>
    signAccessJwt({
      sub: u.userId,
      tenantId,
      role: u.role as never,
      fullName: u.fullName,
      phoneE164: u.phoneE164,
      entityRefId: u.entityRefId ?? null,
    });

  const superToken = await signFor({
    userId: superAdminId,
    role: 'SUPER_ADMIN',
    fullName: 'Platform Super Admin P4',
    phoneE164: superAdminPhone,
  });
  const adminToken = await signFor(adminUser);
  const accountantToken = await signFor(accountantUser);
  const buyerToken = await signFor(buyerUser);

  // =========================================================================
  // 1. Operator management: search, edit, anti-escalation, revoke sessions,
  //    clear OTP lockout, set supervisor PIN, deactivate/reactivate, audit trail
  // =========================================================================
  await t.test('Operator management & strict anti-privilege-escalation', async () => {
    // List & search users
    const listRes = await req('GET', `/api/v1/admin/users?search=${encodeURIComponent(weigherUser.fullName.slice(0, 6))}`, {
      token: adminToken,
    });
    assert.equal(listRes.status, 200);
    const listed = listRes.json as { users: Array<{ user_id: string }> };
    assert.ok(listed.users.some((u) => u.user_id === weigherUser.userId));

    // HARBOUR_ADMIN cannot promote a user to SUPER_ADMIN
    const escPromote = await req('PATCH', `/api/v1/admin/users/${weigherUser.userId}`, {
      token: adminToken,
      body: { role: 'SUPER_ADMIN' },
    });
    assert.equal(escPromote.status, 403);
    assert.equal((escPromote.json as { error: { code: string } }).error.code, 'PRIVILEGE_ESCALATION_BLOCKED');

    // HARBOUR_ADMIN cannot modify an existing SUPER_ADMIN
    const escModifySa = await req('PATCH', `/api/v1/admin/users/${superAdminId}`, {
      token: adminToken,
      body: { fullName: 'Hijacked Name' },
    });
    assert.equal(escModifySa.status, 403);
    assert.equal((escModifySa.json as { error: { code: string } }).error.code, 'PRIVILEGE_ESCALATION_BLOCKED');

    // HARBOUR_ADMIN cannot provision a new SUPER_ADMIN via /tenants/:id/users
    const escCreateSa = await req('POST', `/api/v1/tenants/${fixture.tenantId}/users`, {
      token: adminToken,
      body: {
        phoneE164: '+919847991122',
        role: 'SUPER_ADMIN',
        fullName: 'Rogue Super Admin',
      },
    });
    assert.equal(escCreateSa.status, 403);
    assert.equal((escCreateSa.json as { error: { code: string } }).error.code, 'PRIVILEGE_ESCALATION_BLOCKED');

    // Legitimate edit of weigher name & role works and is audited
    const editRes = await req('PATCH', `/api/v1/admin/users/${weigherUser.userId}`, {
      token: adminToken,
      body: { fullName: 'Updated Weigher Operator', role: 'WEIGHING_OPERATOR' },
    });
    assert.equal(editRes.status, 200);
    assert.equal((editRes.json as { fullName: string }).fullName, 'Updated Weigher Operator');

    // Revoke sessions immediately invalidates an active JWT
    const oldWeigherToken = await signFor(weigherUser);
    const beforeRevoke = await req('GET', '/api/v1/me', { token: oldWeigherToken });
    assert.equal(beforeRevoke.status, 200);

    // Ensure revocation timestamp is strictly after token issuance
    await new Promise((r) => setTimeout(r, 15));
    const revokeRes = await req('POST', `/api/v1/admin/users/${weigherUser.userId}/revoke-sessions`, {
      token: adminToken,
      body: { reason: 'Lost dock tablet' },
    });
    assert.equal(revokeRes.status, 200);

    const afterRevoke = await req('GET', '/api/v1/me', { token: oldWeigherToken });
    assert.equal(afterRevoke.status, 401);
    assert.equal((afterRevoke.json as { error: { code: string } }).error.code, 'SESSION_REVOKED');

    // Fresh token issued AFTER revocation works immediately
    await new Promise((r) => setTimeout(r, 15));
    const freshWeigherToken = await signFor(weigherUser);
    const afterFresh = await req('GET', '/api/v1/me', { token: freshWeigherToken });
    assert.equal(afterFresh.status, 200);

    // Clear OTP lockout removes active failed OTP challenge rows
    await platformDb.query(
      `INSERT INTO core.otp_challenges (
         challenge_id, phone_e164, code_hash, salt, attempts, max_attempts, locked_until, expires_at, created_at
       ) VALUES ($1, $2, 'deadbeef', 'testsalt', 5, 5, NOW() + INTERVAL '5 minutes', NOW() + INTERVAL '5 minutes', NOW())`,
      [`OTP-LOCK-${crypto.randomUUID().slice(0, 8)}`, weigherUser.phoneE164]
    );
    const clearOtpRes = await req('POST', `/api/v1/admin/users/${weigherUser.userId}/clear-otp-lockout`, {
      token: adminToken,
      body: { reason: 'Verified phone owner in person' },
    });
    assert.equal(clearOtpRes.status, 200);
    assert.ok((clearOtpRes.json as { clearedChallenges: number }).clearedChallenges >= 1);

    // Set supervisor PIN stores scrypt hash
    const pinRes = await req('POST', `/api/v1/admin/users/${weigherUser.userId}/supervisor-pin`, {
      token: adminToken,
      body: { pin: '482910', reason: 'Quarterly PIN rotation' },
    });
    assert.equal(pinRes.status, 200);
    const pinRow = await platformDb.query<{ supervisor_pin_hash: string | null }>(
      `SELECT supervisor_pin_hash FROM core.users WHERE user_id = $1`,
      [weigherUser.userId]
    );
    assert.ok(pinRow.rows[0]?.supervisor_pin_hash?.startsWith('scrypt:'));
    assert.equal(verifySupervisorPin('482910', pinRow.rows[0]?.supervisor_pin_hash ?? null, null), true);
    assert.equal(verifySupervisorPin('000000', pinRow.rows[0]?.supervisor_pin_hash ?? null, null), false);

    // Deactivate & reactivate operator
    const deactRes = await req('POST', `/api/v1/admin/users/${weigherUser.userId}/status`, {
      token: adminToken,
      body: { isActive: false, reason: 'Seasonal leave' },
    });
    assert.equal(deactRes.status, 200);
    const blockedAfterDeact = await req('GET', '/api/v1/me', { token: freshWeigherToken });
    assert.equal(blockedAfterDeact.status, 401);

    const reactRes = await req('POST', `/api/v1/admin/users/${weigherUser.userId}/status`, {
      token: adminToken,
      body: { isActive: true, reason: 'Returned to duty' },
    });
    assert.equal(reactRes.status, 200);

    // Verify audit logs recorded every operator management action
    const audits = await platformDb.query<{ action_code: string }>(
      `SELECT action_code FROM core.audit_logs WHERE tenant_id = $1 AND target_id = $2`,
      [fixture.tenantId, weigherUser.userId]
    );
    const codes = new Set(audits.rows.map((r) => r.action_code));
    assert.ok(codes.has('ADMIN_USER_UPDATED'));
    assert.ok(codes.has('ADMIN_USER_SESSIONS_REVOKED'));
    assert.ok(codes.has('ADMIN_USER_OTP_LOCKOUT_CLEARED'));
    assert.ok(codes.has('ADMIN_USER_SUPERVISOR_PIN_SET'));
    assert.ok(codes.has('ADMIN_USER_DEACTIVATED'));
    assert.ok(codes.has('ADMIN_USER_REACTIVATED'));
  });

  // =========================================================================
  // 2. DLT Notification Templates CRUD & unknown template -> DEAD_LETTER
  // =========================================================================
  await t.test('DLT template registry & unknown template code goes straight to DEAD_LETTER', async () => {
    const upsertRes = await req('PUT', '/api/v1/notifications/templates', {
      token: adminToken,
      body: {
        templateCode: 'LOT_SOLD',
        channel: 'SMS',
        locale: 'ml',
        dltTemplateId: '1707173000000001001',
        senderId: 'MNMHMS',
        isUnicode: true,
        bodyTemplate: 'HarbourOS: ലോട്ട് {{lotCode}} വിറ്റു. തുക ₹{{netRupees}}.',
        variables: ['lotCode', 'netRupees'],
        isActive: true,
      },
    });
    assert.equal(upsertRes.status, 200);

    const listTpl = await req('GET', '/api/v1/notifications/templates', { token: adminToken });
    assert.equal(listTpl.status, 200);
    const tpls = (listTpl.json as { templates: Array<{ template_code: string; dlt_template_id: string; locale: string }> }).templates;
    assert.ok(tpls.some((x) => x.template_code === 'LOT_SOLD' && x.locale === 'ml' && x.dlt_template_id === '1707173000000001001'));

    // Enqueue an outbox event with an unknown template code directly
    const badEventId = `EVT-UNK-${crypto.randomUUID().slice(0, 8)}`;
    await platformDb.query(
      `INSERT INTO sync.outbox_events (
         event_id, tenant_id, channel, recipient, template_code, payload_json,
         status, attempts, next_attempt_at, created_at
       ) VALUES ($1, $2, 'SMS', '+919847000111', 'UNKNOWN_PROMO_CODE', '{}', 'PENDING', 0, NOW() - INTERVAL '1 second', NOW())`,
      [badEventId, fixture.tenantId]
    );

    const sentInputs: SmsDispatchInput[] = [];
    const spySmsPort: SmsPort = {
      async sendSms(input) {
        sentInputs.push(input);
        return { providerMessageId: 'spy-1', provider: 'console' };
      },
    };

    const batchRes = await processOutboxBatchOnce(platformDb, spySmsPort, {
      tenantId: fixture.tenantId,
      batchLimit: 50,
    });
    assert.ok(batchRes.deadLettered >= 1);
    assert.equal(
      sentInputs.some((s) => s.eventId === badEventId),
      false,
      'Unknown template code must NEVER be dispatched to SMS provider or OTP template'
    );

    const outboxRow = await platformDb.query<{ status: string; last_error: string }>(
      `SELECT status, last_error FROM sync.outbox_events WHERE event_id = $1`,
      [badEventId]
    );
    assert.equal(outboxRow.rows[0]?.status, 'DEAD_LETTER');
    assert.match(outboxRow.rows[0]?.last_error ?? '', /UNKNOWN_TEMPLATE_CODE/);
  });

  // =========================================================================
  // 3. GST Documents: Bill of Supply, Tax Invoice (CGST+SGST & IGST),
  //    concurrency-safe gap-free FY series, PDF output, buyer IDOR, GSTR-1 CSV
  // =========================================================================
  await t.test('GST documents: intra/inter-state split, concurrent gap-free series, PDF, buyer IDOR & GSTR-1 CSV', async () => {
    // Ensure a second buyer exists in Karnataka (state code 29) for IGST verification
    const kaBuyerId = `BUY-KA-${crypto.randomUUID().slice(0, 8)}`;
    const kaReceivableId = `ACC-BUY-KA-${crypto.randomUUID().slice(0, 6)}`;
    await platformDb.query(
      `INSERT INTO ledger.accounts (account_id, tenant_id, kind, code, name_en, owner_entity_id, balance_paise)
       VALUES ($1, $2, 'BUYER_RECEIVABLE', $3, 'Mangalore Cold Chain Receivable', $4, 0)`,
      [kaReceivableId, fixture.tenantId, `BUY-KA-${kaBuyerId.slice(-4)}`, kaBuyerId]
    );
    await platformDb.query(
      `INSERT INTO harbour.buyers (
         buyer_id, tenant_id, buyer_name, paddle_no, gstin, state_code,
         escrow_balance_paise, approved_credit_paise, receivable_account_id
       ) VALUES ($1, $2, 'Mangalore Cold Chain Exports', 77, '29AABCM5544E1Z1', '29', 500000000, 500000000, $3)`,
      [kaBuyerId, fixture.tenantId, kaReceivableId]
    );

    // Enable HYBRID buyer service fee mode (with legal sign-off) temporarily for GST Tax Invoice + Bill of Supply test
    // then restore FIXED_SAAS_ONLY afterwards for the Mode A SaaS test!
    await platformDb.query(
      `UPDATE core.commission_policies
       SET commercial_mode = 'HYBRID',
           buyer_fee_bps = 100, gst_rate_bps = 1800,
           buyer_fee_sac_code = '996211', fish_hsn_code = '0302',
           legal_signoff_ref = 'TEST-SIGNOFF-01', legal_signoff_date = '2026-01-01'
       WHERE tenant_id = $1`,
      [fixture.tenantId]
    );

    // Fetch vessel, licence & operator tokens to create, inspect, and allocate 3 lots (2 KL, 1 KA)
    const vesselRow = await platformDb.query<{ vessel_id: string }>(
      `SELECT vessel_id FROM harbour.vessels WHERE tenant_id = $1 LIMIT 1`,
      [fixture.tenantId]
    );
    const vesselId = vesselRow.rows[0]!.vessel_id;
    const licenceRow = await platformDb.query<{ licence_id: string }>(
      `SELECT licence_id FROM harbour.auctioneer_licences WHERE tenant_id = $1 LIMIT 1`,
      [fixture.tenantId]
    );
    const auctioneerLicenceId = licenceRow.rows[0]!.licence_id;
    const weigherToken = await signFor(weigherUser);
    const inspectorUser = fixture.users.find((u) => u.role === 'AUTHORIZED_INSPECTOR')!;
    const inspectorToken = await signFor(inspectorUser);
    const auctioneerUser = fixture.users.find((u) => u.role === 'LICENSED_AUCTIONEER')!;
    const auctioneerToken = await signFor(auctioneerUser);

    const allocationIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const buyerIdForLot = i === 2 ? kaBuyerId : fixture.buyerId;
      const createLot = await req('POST', '/api/v1/lots', {
        token: weigherToken,
        body: {
          vesselId,
          speciesId: fixture.speciesId,
          totalBoxes: 10,
          netGrams: '100000',
          weightSource: 'BLE_SCALE',
        },
      });
      assert.equal(createLot.status, 201, createLot.text);
      const lotId = (createLot.json as { lotId: string }).lotId;

      const insp = await req('POST', `/api/v1/lots/${lotId}/inspect`, {
        token: inspectorToken,
        body: { grade: 'A_EXPORT', coreTempC: 2.0, notes: 'Fresh catch' },
      });
      assert.equal(insp.status, 200, insp.text);

      const allocRes = await req('POST', `/api/v1/lots/${lotId}/allocate`, {
        token: auctioneerToken,
        body: {
          sessionId: fixture.sessionId,
          auctionMode: 'PHYSICAL_SHOUT',
          auctioneerLicenceId,
          fencingToken: 1,
          buyerId: buyerIdForLot,
          boxesAllocated: 10,
          pricePerKgPaise: '50000',
          idempotencyKey: `p4-gst-alloc-${i}-${crypto.randomUUID()}`,
        },
      });
      assert.equal(allocRes.status, 201, allocRes.text);
      allocationIds.push((allocRes.json as { allocationId: string }).allocationId);
    }

    // Issue GST documents concurrently across all 3 allocations -> gap-free sequence 1, 2, 3!
    const results = await Promise.all(
      allocationIds.map((allocId) =>
        req('POST', `/api/v1/gst-documents/from-allocation/${allocId}`, {
          token: accountantToken,
          body: {},
        })
      )
    );
    for (const r of results) {
      assert.equal(r.status, 200, `GST issue failed: ${r.text}`);
    }

    const allTaxInvoices = results
      .map((r) => (r.json as { taxInvoice: { document_id: string; sequence_no: number; supply_scope: string; cgst_paise: string; sgst_paise: string; igst_paise: string; hsn_sac_code: string } | null }).taxInvoice)
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    const allBos = results
      .map((r) => (r.json as { billOfSupply: { document_id: string; sequence_no: number; hsn_sac_code: string; total_tax_paise: string } }).billOfSupply);

    // Strictly gap-free sequences 1, 2, 3
    assert.deepEqual(
      allTaxInvoices.map((d) => d.sequence_no).sort((a, b) => a - b),
      [1, 2, 3]
    );
    assert.deepEqual(
      allBos.map((d) => d.sequence_no).sort((a, b) => a - b),
      [1, 2, 3]
    );

    // Intra-state KL buyer -> CGST + SGST; Inter-state KA buyer -> IGST
    const intraTi = (results[0]!.json as { taxInvoice: { document_id: string; supply_scope: string; cgst_paise: string; sgst_paise: string; igst_paise: string; hsn_sac_code: string } }).taxInvoice;
    assert.equal(intraTi.supply_scope, 'INTRA_STATE');
    assert.ok(BigInt(intraTi.cgst_paise) > 0n);
    assert.ok(BigInt(intraTi.sgst_paise) > 0n);
    assert.equal(BigInt(intraTi.igst_paise), 0n);
    assert.equal(intraTi.hsn_sac_code, '996211');

    const interTi = (results[2]!.json as { taxInvoice: { document_id: string; supply_scope: string; cgst_paise: string; sgst_paise: string; igst_paise: string } }).taxInvoice;
    assert.equal(interTi.supply_scope, 'INTER_STATE');
    assert.equal(BigInt(interTi.cgst_paise), 0n);
    assert.equal(BigInt(interTi.sgst_paise), 0n);
    assert.ok(BigInt(interTi.igst_paise) > 0n);

    // Bill of Supply has HSN 0302 and 0 tax
    assert.equal(allBos[0]!.hsn_sac_code, '0302');
    assert.equal(BigInt(allBos[0]!.total_tax_paise), 0n);

    // PDF download works for own buyer & accountant, blocked (403) for another buyer (IDOR)
    const ownPdfRes = await req('GET', `/api/v1/gst-documents/${intraTi.document_id}/pdf`, {
      token: buyerToken,
    });
    assert.equal(ownPdfRes.status, 200);
    assert.match(ownPdfRes.headers.get('content-type') ?? '', /application\/pdf/);
    assert.ok(ownPdfRes.buf.toString('latin1').startsWith('%PDF-1.4'));

    const idorPdfRes = await req('GET', `/api/v1/gst-documents/${interTi.document_id}/pdf`, {
      token: buyerToken,
    });
    assert.equal(idorPdfRes.status, 403, 'Buyer must not download another buyer GST PDF');

    // Cross-tenant buyer also blocked
    const otherBuyerToken = await signFor(otherBuyerUser, otherFixture.tenantId);
    const crossTenantPdf = await req('GET', `/api/v1/gst-documents/${intraTi.document_id}/pdf`, {
      token: otherBuyerToken,
    });
    assert.ok(crossTenantPdf.status === 403 || crossTenantPdf.status === 404);

    // GSTR-1 CSV export for current billing month
    const listDocs = await req('GET', '/api/v1/gst-documents', { token: accountantToken });
    assert.equal(listDocs.status, 200);
    const firstMonth = (listDocs.json as { documents: Array<{ billing_month: string }> }).documents[0]!.billing_month;

    const gstr1CsvRes = await req('GET', `/api/v1/gst-documents/gstr1?month=${firstMonth}&format=csv`, {
      token: accountantToken,
    });
    assert.equal(gstr1CsvRes.status, 200);
    assert.match(gstr1CsvRes.headers.get('content-type') ?? '', /text\/csv/);
    assert.ok(gstr1CsvRes.text.includes('GSTR1_Section,Document_Type'));
    assert.ok(gstr1CsvRes.text.includes('TAX_INVOICE'));
    assert.ok(gstr1CsvRes.text.includes('BILL_OF_SUPPLY'));
  });

  // =========================================================================
  // 4. Mode A SaaS Billing + Grace Period Auto-Suspension + Mark Paid Restore
  // =========================================================================
  await t.test('Mode A SaaS billing: legal sign-off gate, shared GST engine invoice, grace suspension & paid restoration', async () => {
    // Restore active policy to FIXED_SAAS_ONLY with no legal signoff so Mode B revenue-share gate is tested cleanly
    await platformDb.query(
      `UPDATE core.commission_policies
       SET commercial_mode = 'FIXED_SAAS_ONLY', legal_signoff_ref = NULL, legal_signoff_date = NULL
       WHERE tenant_id = $1`,
      [fixture.tenantId]
    );

    // Reject revenue-share mode without matching policy + legal sign-off
    const blockedRevShare = await req('PUT', `/api/v1/saas/subscriptions/${fixture.tenantId}`, {
      token: superToken,
      body: {
        planCode: 'MODE_B_SHARE',
        planName: 'Tech Share Attempt',
        commercialMode: 'INSTITUTIONAL_TECH_SHARE',
        monthlyFeePaise: '2500000',
        gracePeriodDays: 10,
      },
    });
    assert.equal(blockedRevShare.status, 422);
    assert.equal(
      (blockedRevShare.json as { error: { code: string } }).error.code,
      'REVENUE_SHARE_SIGNOFF_REQUIRED'
    );

    // Mode A Fixed SaaS succeeds cleanly
    const subRes = await req('PUT', `/api/v1/saas/subscriptions/${fixture.tenantId}`, {
      token: superToken,
      body: {
        planCode: 'MODE_A_STANDARD',
        planName: 'HarbourOS Mode A Fixed Monthly Plan',
        commercialMode: 'FIXED_SAAS_ONLY',
        monthlyFeePaise: '2500000',
        gracePeriodDays: 10,
      },
    });
    assert.equal(subRes.status, 200);

    // Issue monthly platform invoice via shared GST engine
    const invRes = await req('POST', '/api/v1/saas/invoices/generate', {
      token: superToken,
      body: {
        tenantId: fixture.tenantId,
        billingMonth: '2026-10',
        issueDate: '2026-10-01',
        dueDays: 5,
      },
    });
    assert.equal(invRes.status, 200, invRes.text);
    const invPayload = invRes.json as {
      invoice: { saas_invoice_id: string; due_date: string; grace_until_date: string; total_paise: string };
      gstDocument: { document_id: string; doc_type: string; total_invoice_paise: string };
    };
    assert.equal(invPayload.gstDocument.doc_type, 'SAAS_TAX_INVOICE');
    assert.equal(invPayload.invoice.due_date, '2026-10-06');
    assert.equal(invPayload.invoice.grace_until_date, '2026-10-16');
    assert.equal(String(invPayload.invoice.total_paise), '2950000');

    // Download SaaS Tax Invoice PDF
    const saasPdf = await req('GET', `/api/v1/gst-documents/${invPayload.gstDocument.document_id}/pdf`, {
      token: superToken,
    });
    assert.equal(saasPdf.status, 200);
    assert.ok(saasPdf.buf.toString('latin1').startsWith('%PDF-1.4'));

    // Evaluate grace at 2026-10-10 (past due_date 10-06, inside grace 10-16) -> GRACE_PERIOD (not suspended yet)
    const evalGrace = await req('POST', '/api/v1/saas/billing/evaluate-grace', {
      token: superToken,
      body: { tenantId: fixture.tenantId, asOfDate: '2026-10-10' },
    });
    assert.equal(evalGrace.status, 200);
    assert.equal(
      (evalGrace.json as { transitions: Array<{ action: string }> }).transitions[0]?.action,
      'ENTERED_GRACE_PERIOD'
    );

    // Evaluate grace at 2026-10-20 (past grace_until_date 10-16) -> auto-SUSPENDS tenant into read-only mode
    const evalSuspend = await req('POST', '/api/v1/saas/billing/evaluate-grace', {
      token: superToken,
      body: { tenantId: fixture.tenantId, asOfDate: '2026-10-20' },
    });
    assert.equal(evalSuspend.status, 200);
    assert.equal(
      (evalSuspend.json as { transitions: Array<{ action: string }> }).transitions[0]?.action,
      'SUSPENDED_PAST_GRACE'
    );

    // Suspended tenant allows GET reads (200) but blocks non-GET writes (403 TENANT_SUSPENDED)
    const readWhileSusp = await req('GET', '/api/v1/gst-documents', { token: adminToken });
    assert.equal(readWhileSusp.status, 200);

    const writeWhileSusp = await req('POST', '/api/v1/auction/floors', {
      token: adminToken,
      body: { floorCode: 'PIT-Z', nameEn: 'Should Be Blocked' },
    });
    assert.equal(writeWhileSusp.status, 403);
    assert.equal((writeWhileSusp.json as { error: { code: string } }).error.code, 'TENANT_SUSPENDED');

    // Marking the overdue SaaS invoice PAID automatically restores tenant to ACTIVE!
    const paidRes = await req('POST', `/api/v1/saas/invoices/${invPayload.invoice.saas_invoice_id}/mark-paid`, {
      token: superToken,
      body: { paymentRef: 'UTR-SAAS-20261021-8899' },
    });
    assert.equal(paidRes.status, 200);

    // Tenant writes resume immediately after payment restoration
    const writeAfterRestore = await req('POST', '/api/v1/auction/floors', {
      token: adminToken,
      body: { floorCode: 'PIT-RESTORED', nameEn: 'Restored Pit' },
    });
    assert.equal(writeAfterRestore.status, 201);
  });

  // =========================================================================
  // 5. Tenant Lifecycle: list, suspend (read-only), reactivate, offboard + export + CLI
  // =========================================================================
  await t.test('Tenant lifecycle: list, suspend read-only, reactivate, offboard & full redacted export', async () => {
    const listTenants = await req('GET', '/api/v1/tenants', { token: superToken });
    assert.equal(listTenants.status, 200);
    assert.ok(
      (listTenants.json as { tenants: Array<{ tenant_id: string }> }).tenants.some(
        (x) => x.tenant_id === otherFixture.tenantId
      )
    );

    const otherAdmin = otherFixture.users.find((u) => u.role === 'HARBOUR_ADMIN')!;
    const otherAdminToken = await signFor(otherAdmin, otherFixture.tenantId);

    // Suspend otherFixture -> read-only
    const susp = await req('POST', `/api/v1/tenants/${otherFixture.tenantId}/suspend`, {
      token: superToken,
      body: { reason: 'Compliance review hold' },
    });
    assert.equal(susp.status, 200);

    const blockedWrite = await req('POST', '/api/v1/auction/floors', {
      token: otherAdminToken,
      body: { floorCode: 'PIT-HOLD', nameEn: 'Blocked Pit' },
    });
    assert.equal(blockedWrite.status, 403);
    assert.equal((blockedWrite.json as { error: { code: string } }).error.code, 'TENANT_SUSPENDED');

    // Reactivate -> writes work again
    const react = await req('POST', `/api/v1/tenants/${otherFixture.tenantId}/reactivate`, {
      token: superToken,
      body: { reason: 'Review cleared' },
    });
    assert.equal(react.status, 200);
    const okWrite = await req('POST', '/api/v1/auction/floors', {
      token: otherAdminToken,
      body: { floorCode: 'PIT-OK', nameEn: 'Active Pit' },
    });
    assert.equal(okWrite.status, 201);

    // Offboard with full redacted export bundle
    const offboard = await req('POST', `/api/v1/tenants/${otherFixture.tenantId}/offboard`, {
      token: superToken,
      body: { reason: 'Harbour migrated to state cluster' },
    });
    assert.equal(offboard.status, 200);
    const offBody = offboard.json as {
      tenantId: string;
      status: string;
      exportSha256: string;
      exportBundle: { tenantId: string; data: { users: Array<Record<string, unknown>> } };
    };
    assert.equal(offBody.status, 'OFFBOARDED');
    assert.equal(offBody.exportBundle.tenantId, otherFixture.tenantId);
    assert.equal(offBody.exportSha256.length, 64);
    // Secret hygiene: supervisor_pin_hash and pin_code must never appear in exported user records
    for (const u of offBody.exportBundle.data.users) {
      assert.equal('supervisor_pin_hash' in u, false, 'supervisor_pin_hash must be redacted from tenant export');
      assert.equal('pin_code' in u, false, 'pin_code must be redacted from tenant export');
    }

    // Offboarded tenant deactivates operator sessions (401) and blocks writes
    const blockedOff = await req('POST', '/api/v1/auction/floors', {
      token: otherAdminToken,
      body: { floorCode: 'PIT-OFF', nameEn: 'Offboarded Pit' },
    });
    assert.ok(blockedOff.status === 401 || blockedOff.status === 403);

    // Direct export endpoint returns downloadable JSON + SHA-256 header
    const dlExport = await req('GET', `/api/v1/tenants/${otherFixture.tenantId}/export`, {
      token: superToken,
    });
    assert.equal(dlExport.status, 200);
    assert.equal((dlExport.headers.get('x-export-sha256') ?? '').length, 64);

    // CLI export function produces identical structured export with SHA-256
    const cliBundle = await exportTenantDataBundle(platformDb, otherFixture.tenantId);
    assert.equal(cliBundle.payload.tenantId, otherFixture.tenantId);
    assert.equal(cliBundle.sha256.length, 64);
  });
});
