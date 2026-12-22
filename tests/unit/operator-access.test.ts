import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRemainingSeconds,
  formatGrantCountdown,
  isGrantActiveAt,
  scopeLabelKey,
  validateGrantRequest,
  type AccessGrantView,
} from '../../src/web/lib/operator-access.ts';

describe('operator-access client helpers', () => {
  it('formats countdowns cleanly and clamps negative values to 00:00', () => {
    assert.equal(formatGrantCountdown(3599), '59:59');
    assert.equal(formatGrantCountdown(65), '01:05');
    assert.equal(formatGrantCountdown(0), '00:00');
    assert.equal(formatGrantCountdown(-12), '00:00');
  });

  it('computes remaining seconds and active status strictly against nowMs', () => {
    const now = Date.parse('2026-12-20T10:00:00Z');
    const grant: AccessGrantView = {
      id: 'grt_1',
      tenantId: 'ten_1',
      requestedBy: 'usr_super',
      scope: 'DATA_READ',
      reason: 'Verifying ledger reconciliation mismatch ticket 1042.',
      status: 'ACTIVE',
      requestedAt: '2026-12-20T09:50:00Z',
      expiresAt: '2026-12-20T10:05:30Z',
      remainingSeconds: 330,
    };
    assert.equal(computeRemainingSeconds(grant.expiresAt, now), 330);
    assert.equal(isGrantActiveAt(grant, now), true);
    assert.equal(isGrantActiveAt(grant, now + 400_000), false);
    assert.equal(isGrantActiveAt({ ...grant, status: 'REVOKED' }, now), false);
  });

  it('enforces minimum 20-char reason and maximum 60-minute duration', () => {
    assert.ok(validateGrantRequest('too short'));
    assert.equal(validateGrantRequest('Need temporary access to inspect settlement ticket 42.'), null);
    assert.ok(validateGrantRequest('Need temporary access to inspect settlement ticket 42.', 61));
    assert.ok(validateGrantRequest('Need temporary access to inspect settlement ticket 42.', 0));
    assert.equal(validateGrantRequest('Need temporary access to inspect settlement ticket 42.', 60), null);
  });

  it('maps every scope to an i18n key', () => {
    assert.equal(scopeLabelKey('DATA_READ'), 'operatorAccess.scopeDataRead');
    assert.equal(scopeLabelKey('MASTERDATA_WRITE'), 'operatorAccess.scopeMasterdataWrite');
    assert.equal(scopeLabelKey('LOT_WRITE'), 'operatorAccess.scopeLotWrite');
    assert.equal(scopeLabelKey('LEDGER_WRITE'), 'operatorAccess.scopeLedgerWrite');
  });
});
