import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAuthError,
  computeResendSecondsLeft,
  normalizePhoneInput,
  resolveStepDirection,
  resolveWorkspaceTransitionDirection,
  sanitizeOtpDigits,
  sanitizeShortCode,
  validateFirstRunSetup,
  validateOtpCode,
  validatePhoneE164,
} from '../../src/web/lib/auth-flow.ts';

describe('HarbourOS auth-flow helpers', () => {
  it('normalizes Indian mobile formats and preserves valid E.164 numbers', () => {
    assert.equal(normalizePhoneInput('98470 00001'), '+919847000001');
    assert.equal(normalizePhoneInput('09847000001'), '+919847000001');
    assert.equal(normalizePhoneInput('91 98470-00001'), '+919847000001');
    assert.equal(normalizePhoneInput('+91 (98470) 00001'), '+919847000001');
    assert.equal(normalizePhoneInput('+447911123456'), '+447911123456');
    assert.equal(normalizePhoneInput('   '), '');
  });

  it('validates E.164 phone numbers cleanly', () => {
    assert.deepEqual(validatePhoneE164(''), {
      ok: false,
      normalized: '',
      errorKey: 'phoneRequired',
    });
    assert.deepEqual(validatePhoneE164('+91'), {
      ok: false,
      normalized: '+91',
      errorKey: 'phoneRequired',
    });
    assert.deepEqual(validatePhoneE164('12345'), {
      ok: false,
      normalized: '12345',
      errorKey: 'phoneInvalid',
    });
    assert.deepEqual(validatePhoneE164('98470 00001'), {
      ok: true,
      normalized: '+919847000001',
    });
  });

  it('sanitizes and validates 6-digit OTP inputs', () => {
    assert.equal(sanitizeOtpDigits('12a3-4 56789'), '123456');
    assert.deepEqual(validateOtpCode('12345'), {
      ok: false,
      digits: '12345',
      errorKey: 'otpIncomplete',
    });
    assert.deepEqual(validateOtpCode('12 34 56'), {
      ok: true,
      digits: '123456',
    });
  });

  it('validates first-run harbour setup inputs and normalizes code/phone', () => {
    assert.equal(sanitizeShortCode('kch-01!@#'), 'KCH01');

    const badName = validateFirstRunSetup({
      harbourNameEn: 'A',
      shortCode: 'KCH',
      adminFullName: 'Ravi Nair',
      adminPhoneE164: '9847000001',
      supervisorPin: '1234',
    });
    assert.equal(badName.ok, false);
    assert.equal(badName.errorKey, 'setupHarbourNameError');

    const badCode = validateFirstRunSetup({
      harbourNameEn: 'Cochin Harbour',
      shortCode: 'K',
      adminFullName: 'Ravi Nair',
      adminPhoneE164: '9847000001',
      supervisorPin: '1234',
    });
    assert.equal(badCode.ok, false);
    assert.equal(badCode.errorKey, 'setupShortCodeError');

    const badPin = validateFirstRunSetup({
      harbourNameEn: 'Cochin Harbour',
      shortCode: 'kch',
      adminFullName: 'Ravi Nair',
      adminPhoneE164: '9847000001',
      supervisorPin: '12',
    });
    assert.equal(badPin.ok, false);
    assert.equal(badPin.errorKey, 'setupPinError');

    const valid = validateFirstRunSetup({
      harbourNameEn: '  Cochin Fisheries Harbour  ',
      shortCode: 'kch',
      adminFullName: '  Ravi Nair ',
      adminPhoneE164: '98470 00001',
      supervisorPin: '4821',
    });
    assert.equal(valid.ok, true);
    assert.equal(valid.normalizedName, 'Cochin Fisheries Harbour');
    assert.equal(valid.normalizedCode, 'KCH');
    assert.equal(valid.normalizedAdmin, 'Ravi Nair');
    assert.equal(valid.normalizedPhone, '+919847000001');
  });

  it('computes resend cooldown seconds remaining safely', () => {
    assert.equal(computeResendSecondsLeft(null, 1000), 0);
    assert.equal(computeResendSecondsLeft(1000, 1000), 0);
    assert.equal(computeResendSecondsLeft(1000, 5000), 0);
    assert.equal(computeResendSecondsLeft(15_200, 10_000), 6);
    assert.equal(computeResendSecondsLeft(40_000, 10_000), 30);
  });

  it('classifies auth error messages into user-facing kinds', () => {
    assert.equal(classifyAuthError('Harbour ALREADY_INITIALIZED'), 'already_initialized');
    assert.equal(classifyAuthError('Account temporarily locked after 5 attempts'), 'locked');
    assert.equal(classifyAuthError('429 Too many requests, wait 30s'), 'rate_limited');
    assert.equal(classifyAuthError('Failed to fetch'), 'network');
    assert.equal(classifyAuthError('Invalid OTP code'), 'invalid_otp');
    assert.equal(classifyAuthError('Unexpected server error'), 'generic');
  });

  it('resolves directional step and workspace transitions', () => {
    assert.equal(resolveStepDirection('checking', 'phone'), 'fade');
    assert.equal(resolveStepDirection('phone', 'otp'), 'forward');
    assert.equal(resolveStepDirection('otp', 'phone'), 'backward');
    assert.equal(resolveStepDirection('setup', 'phone'), 'forward');
    assert.equal(resolveStepDirection('phone', 'setup'), 'backward');

    const order = ['weighing', 'inspector', 'pit', 'buyer', 'fisher', 'harbour', 'platform'];
    assert.equal(resolveWorkspaceTransitionDirection('weighing', 'pit', order), 'forward');
    assert.equal(resolveWorkspaceTransitionDirection('harbour', 'buyer', order), 'backward');
    assert.equal(resolveWorkspaceTransitionDirection('pit', 'pit', order), 'fade');
    assert.equal(resolveWorkspaceTransitionDirection('unknown', 'pit', order), 'fade');
  });
});
