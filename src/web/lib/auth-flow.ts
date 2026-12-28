/**
 * Pure, zero-dependency auth flow helpers for HarbourOS login & first-run setup.
 * Decoupled from React/DOM so validation, formatting, error classification,
 * cooldowns, and directional transitions are fast to unit test.
 */

export type LoginViewStep = 'checking' | 'setup' | 'phone' | 'otp';
export type LoginNoticeReason = 'signed_out' | 'session_expired' | null;
export type TransitionDirection = 'forward' | 'backward' | 'fade';

export type PhoneValidationErrorKey = 'phoneRequired' | 'phoneInvalid';
export type OtpValidationErrorKey = 'otpIncomplete';
export type SetupValidationErrorKey =
  | 'setupHarbourNameError'
  | 'setupShortCodeError'
  | 'setupAdminNameError'
  | 'phoneInvalid'
  | 'setupPinError';

export type AuthErrorKind =
  | 'invalid_otp'
  | 'locked'
  | 'rate_limited'
  | 'network'
  | 'already_initialized'
  | 'generic';

export const OTP_LENGTH = 6;
export const OTP_RESEND_COOLDOWN_MS = 30_000;

/**
 * Normalizes a user-typed mobile number into E.164 when unambiguous.
 * - Strips spaces, hyphens, parentheses, and dots.
 * - Bare 10-digit Indian mobile numbers (starting 6–9) get prefixed with `+91`.
 * - Leading `0` followed by 10-digit Indian mobile number becomes `+91...`.
 * - Leading `91` followed by 10 digits (12 digits total) becomes `+91...`.
 */
export function normalizePhoneInput(raw: string): string {
  const compact = raw.replace(/[\s\-().]/g, '');
  if (!compact) return '';
  if (compact.startsWith('+')) {
    return `+${compact.slice(1).replace(/\D/g, '')}`;
  }
  const digits = compact.replace(/\D/g, '');
  if (/^[6-9]\d{9}$/.test(digits)) {
    return `+91${digits}`;
  }
  if (/^0[6-9]\d{9}$/.test(digits)) {
    return `+91${digits.slice(1)}`;
  }
  if (/^91[6-9]\d{9}$/.test(digits)) {
    return `+${digits}`;
  }
  return compact;
}

export function validatePhoneE164(raw: string): {
  ok: boolean;
  normalized: string;
  errorKey?: PhoneValidationErrorKey;
} {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '+91' || trimmed === '+') {
    return { ok: false, normalized: trimmed, errorKey: 'phoneRequired' };
  }
  const normalized = normalizePhoneInput(trimmed);
  if (!/^\+[1-9][0-9]{7,14}$/.test(normalized)) {
    return { ok: false, normalized, errorKey: 'phoneInvalid' };
  }
  return { ok: true, normalized };
}

export function sanitizeOtpDigits(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, OTP_LENGTH);
}

export function validateOtpCode(raw: string): {
  ok: boolean;
  digits: string;
  errorKey?: OtpValidationErrorKey;
} {
  const digits = sanitizeOtpDigits(raw);
  if (digits.length !== OTP_LENGTH) {
    return { ok: false, digits, errorKey: 'otpIncomplete' };
  }
  return { ok: true, digits };
}

export function sanitizeShortCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

export interface FirstRunSetupInput {
  harbourNameEn: string;
  shortCode: string;
  adminFullName: string;
  adminPhoneE164: string;
  supervisorPin: string;
}

export function validateFirstRunSetup(input: FirstRunSetupInput): {
  ok: boolean;
  errorKey?: SetupValidationErrorKey;
  normalizedName: string;
  normalizedCode: string;
  normalizedAdmin: string;
  normalizedPhone: string;
  normalizedPin: string;
} {
  const normalizedName = input.harbourNameEn.trim();
  const normalizedCode = sanitizeShortCode(input.shortCode);
  const normalizedAdmin = input.adminFullName.trim();
  const normalizedPhone = normalizePhoneInput(input.adminPhoneE164);
  const normalizedPin = input.supervisorPin.trim();

  if (normalizedName.length < 2) {
    return {
      ok: false,
      errorKey: 'setupHarbourNameError',
      normalizedName,
      normalizedCode,
      normalizedAdmin,
      normalizedPhone,
      normalizedPin,
    };
  }
  if (!/^[A-Z0-9]{2,6}$/.test(normalizedCode)) {
    return {
      ok: false,
      errorKey: 'setupShortCodeError',
      normalizedName,
      normalizedCode,
      normalizedAdmin,
      normalizedPhone,
      normalizedPin,
    };
  }
  if (normalizedAdmin.length < 2) {
    return {
      ok: false,
      errorKey: 'setupAdminNameError',
      normalizedName,
      normalizedCode,
      normalizedAdmin,
      normalizedPhone,
      normalizedPin,
    };
  }
  if (!/^\+[1-9][0-9]{7,14}$/.test(normalizedPhone)) {
    return {
      ok: false,
      errorKey: 'phoneInvalid',
      normalizedName,
      normalizedCode,
      normalizedAdmin,
      normalizedPhone,
      normalizedPin,
    };
  }
  if (normalizedPin.length < 4) {
    return {
      ok: false,
      errorKey: 'setupPinError',
      normalizedName,
      normalizedCode,
      normalizedAdmin,
      normalizedPhone,
      normalizedPin,
    };
  }

  return {
    ok: true,
    normalizedName,
    normalizedCode,
    normalizedAdmin,
    normalizedPhone,
    normalizedPin,
  };
}

export function computeResendSecondsLeft(
  resendAvailableAtMs: number | null,
  nowMs: number
): number {
  if (resendAvailableAtMs === null) return 0;
  const remaining = resendAvailableAtMs - nowMs;
  if (remaining <= 0) return 0;
  return Math.ceil(remaining / 1000);
}

export function classifyAuthError(message: string): AuthErrorKind {
  if (/already initialized|ALREADY_INITIALIZED/i.test(message)) {
    return 'already_initialized';
  }
  if (/locked|too many failed|max attempts|lockout/i.test(message)) {
    return 'locked';
  }
  if (/rate limit|too many requests|429|cooldown|wait/i.test(message)) {
    return 'rate_limited';
  }
  if (/failed to fetch|networkerror|offline|econnrefused|load failed|503/i.test(message)) {
    return 'network';
  }
  if (/invalid otp|wrong otp|expired otp|incorrect code|invalid code|verification failed/i.test(message)) {
    return 'invalid_otp';
  }
  return 'generic';
}

const LOGIN_STEP_ORDER: Record<LoginViewStep, number> = {
  checking: 0,
  setup: 1,
  phone: 2,
  otp: 3,
};

export function resolveStepDirection(
  prev: LoginViewStep,
  next: LoginViewStep
): TransitionDirection {
  if (prev === next || prev === 'checking') return 'fade';
  return LOGIN_STEP_ORDER[next] > LOGIN_STEP_ORDER[prev] ? 'forward' : 'backward';
}

export function resolveWorkspaceTransitionDirection(
  prevId: string,
  nextId: string,
  orderedIds: ReadonlyArray<string>
): TransitionDirection {
  if (prevId === nextId) return 'fade';
  const prevIdx = orderedIds.indexOf(prevId);
  const nextIdx = orderedIds.indexOf(nextId);
  if (prevIdx === -1 || nextIdx === -1) return 'fade';
  return nextIdx > prevIdx ? 'forward' : 'backward';
}
