import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Languages, Lock, Phone, RotateCw, WifiOff } from 'lucide-react';
import { HarbourLoader, MaritimeCrestSvgEmblem, Toast } from '@web/ui/index.tsx';
import { useI18n } from '@web/i18n/index.tsx';
import { apiRequest, type SessionUser } from '@web/lib/api.ts';
import {
  classifyAuthError,
  computeResendSecondsLeft,
  resolveStepDirection,
  validateOtpCode,
  validatePhoneE164,
  type LoginNoticeReason,
  type LoginViewStep,
  type OtpValidationErrorKey,
  type PhoneValidationErrorKey,
} from '@web/lib/auth-flow.ts';
import {
  FluidOceanBackdrop,
  Harbour3DStage,
  OtpKeycapSlots,
  TactileButton3D,
  TactileInput3D,
} from './Portal3DPrimitives.tsx';
import { LoginSetupForm } from './LoginSetupForm.tsx';

export interface FirstRunCompletePayload {
  accessToken: string;
  user: SessionUser;
  tenantId: string;
  tenantName: string;
}

export interface LoginPortalScreenProps {
  user: SessionUser | null;
  phoneInput: string;
  onChangePhoneInput: (val: string) => void;
  otpInput: string;
  onChangeOtpInput: (val: string) => void;
  devEchoOtp: string | null;
  authError: string | null;
  onDismissAuthError: () => void;
  authSuccess: string | null;
  onDismissAuthSuccess: () => void;
  authBusy?: boolean | undefined;
  otpResendAvailableAt?: number | null | undefined;
  loginNotice?: LoginNoticeReason | undefined;
  onDismissLoginNotice?: (() => void) | undefined;
  isOnline?: boolean | undefined;
  onRequestOtp: (e?: React.FormEvent, overridePhone?: string) => Promise<void>;
  onVerifyOtp: (e: React.FormEvent, overrideOtp?: string) => Promise<void>;
  onBackToWorkspace: () => void;
  onOpenOnboarding?: () => void;
  onFirstRunComplete?: (payload: FirstRunCompletePayload) => Promise<void>;
}

export const LoginPortalScreen: React.FC<LoginPortalScreenProps> = ({
  user,
  phoneInput,
  onChangePhoneInput,
  otpInput,
  onChangeOtpInput,
  devEchoOtp,
  authError,
  onDismissAuthError,
  authSuccess,
  onDismissAuthSuccess,
  authBusy = false,
  otpResendAvailableAt = null,
  loginNotice = null,
  onDismissLoginNotice,
  isOnline = true,
  onRequestOtp,
  onVerifyOtp,
  onBackToWorkspace,
  onFirstRunComplete,
}) => {
  const isDevSandbox = !import.meta.env.PROD;
  const { locale, setLocale, t } = useI18n();
  const [editingNumber, setEditingNumber] = useState(false);
  const [setupStatus, setSetupStatus] = useState<'checking' | 'needs_setup' | 'initialized'>('checking');
  const [alreadyInitializedNotice, setAlreadyInitializedNotice] = useState(false);
  const [phoneErrorKey, setPhoneErrorKey] = useState<PhoneValidationErrorKey | null>(null);
  const [otpErrorKey, setOtpErrorKey] = useState<OtpValidationErrorKey | null>(null);
  const [shakeKey, setShakeKey] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const otpStep = (Boolean(authSuccess) || Boolean(devEchoOtp)) && !editingNumber;
  const currentStep: LoginViewStep =
    setupStatus === 'checking'
      ? 'checking'
      : setupStatus === 'needs_setup'
        ? 'setup'
        : otpStep
          ? 'otp'
          : 'phone';

  const prevStepRef = useRef<LoginViewStep>(currentStep);
  const transitionClass = useMemo(() => {
    const dir = resolveStepDirection(prevStepRef.current, currentStep);
    if (dir === 'forward') return 'animate-step-forward';
    if (dir === 'backward') return 'animate-step-backward';
    return 'animate-page-enter';
  }, [currentStep]);

  useEffect(() => {
    prevStepRef.current = currentStep;
  }, [currentStep]);

  useEffect(() => {
    let active = true;
    void apiRequest<{ initialized: boolean }>('/api/v1/setup/status')
      .then((res) => {
        if (!active) return;
        setSetupStatus(res.initialized ? 'initialized' : 'needs_setup');
      })
      .catch(() => {
        if (active) {
          setSetupStatus('initialized');
        }
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (otpResendAvailableAt !== null) {
      setNowMs(Date.now());
    }
  }, [otpResendAvailableAt]);

  const resendSecondsLeft = computeResendSecondsLeft(otpResendAvailableAt, nowMs);
  const resendActive = otpStep && resendSecondsLeft > 0;
  useEffect(() => {
    if (!resendActive) return;
    let timerId: number | null = null;
    const start = (): void => {
      if (timerId !== null || document.hidden) return;
      timerId = window.setInterval(() => setNowMs(Date.now()), 1000);
    };
    const stop = (): void => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };
    const onVisibility = (): void => {
      if (document.hidden) {
        stop();
      } else {
        setNowMs(Date.now());
        start();
      }
    };
    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [resendActive]);

  useEffect(() => {
    if (authError && otpStep) {
      setShakeKey((k) => k + 1);
    }
  }, [authError, otpStep]);

  const errorMeta = useMemo(() => {
    if (!authError) return null;
    const kind = classifyAuthError(authError);
    if (kind === 'locked') {
      return {
        tone: 'danger' as const,
        title: t('login.lockedTitle'),
        message: t('login.lockedHint'),
      };
    }
    if (kind === 'rate_limited') {
      return {
        tone: 'warn' as const,
        title: t('login.rateLimitTitle'),
        message: t('login.rateLimitHint'),
      };
    }
    if (kind === 'network') {
      return {
        tone: 'warn' as const,
        title: t('login.signInFailed'),
        message: t('login.networkErrorHint'),
      };
    }
    return {
      tone: 'danger' as const,
      title: t('login.signInFailed'),
      message: authError,
    };
  }, [authError, t]);

  const handlePhoneSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setPhoneErrorKey(null);
    const check = validatePhoneE164(phoneInput);
    if (!check.ok) {
      setPhoneErrorKey(check.errorKey ?? 'phoneInvalid');
      return;
    }
    if (check.normalized !== phoneInput) {
      onChangePhoneInput(check.normalized);
    }
    setEditingNumber(false);
    setOtpErrorKey(null);
    onDismissLoginNotice?.();
    await onRequestOtp(e, check.normalized);
  };

  const handleOtpSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setOtpErrorKey(null);
    const check = validateOtpCode(otpInput);
    if (!check.ok) {
      setOtpErrorKey(check.errorKey ?? 'otpIncomplete');
      setShakeKey((k) => k + 1);
      return;
    }
    await onVerifyOtp(e, check.digits);
  };

  const handleResendOtp = async (): Promise<void> => {
    if (authBusy || resendSecondsLeft > 0) return;
    const check = validatePhoneE164(phoneInput);
    if (!check.ok) return;
    setOtpErrorKey(null);
    onChangeOtpInput('');
    await onRequestOtp(undefined, check.normalized);
    setNowMs(Date.now());
  };

  return (
    <div className="portal-fluid-canvas relative min-h-screen min-h-[100dvh] flex flex-col text-[var(--text-primary)] overflow-x-clip">
      <FluidOceanBackdrop />
      <Harbour3DStage />

      {/* Minimal Top Bar */}
      <header className="relative z-10 pointer-events-none w-full max-w-6xl mx-auto px-5 sm:px-8 pt-[calc(14px+env(safe-area-inset-top))] sm:pt-[calc(18px+env(safe-area-inset-top))] pb-1 sm:pb-2 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <MaritimeCrestSvgEmblem size={32} />
          <span className="text-base font-bold tracking-tight text-[var(--text-primary)] whitespace-nowrap">
            {t('login.harbour')}
          </span>
        </div>

        <div className="flex items-center gap-2 pointer-events-auto">
          <button
            type="button"
            data-testid="login-locale-toggle"
            onClick={() => setLocale(locale === 'en' ? 'ml' : 'en')}
            aria-label={locale === 'en' ? 'Switch to Malayalam' : 'Switch to English'}
            className="harbour-press min-h-[40px] inline-flex items-center gap-1.5 px-3 rounded-xl text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] bg-[var(--bg-surface)]/80 border border-[var(--border-hair)] hover:border-[var(--navy-300)] cursor-pointer whitespace-nowrap"
          >
            <Languages className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{locale === 'en' ? t('login.switchToMalayalam') : t('login.switchToEnglish')}</span>
          </button>

          {user && (
            <button
              type="button"
              onClick={onBackToWorkspace}
              className="harbour-press min-h-[40px] inline-flex items-center gap-1.5 px-3 rounded-xl text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface)]/80 cursor-pointer whitespace-nowrap"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> {t('login.backToWorkspace')}
            </button>
          )}
        </div>
      </header>

      {/* Main Split / Tablet-Stacked Stage */}
      <main className="relative z-10 pointer-events-none flex-1 w-full max-w-6xl mx-auto px-5 sm:px-8 pt-2 pb-[calc(16px+env(safe-area-inset-bottom))] sm:py-3 lg:py-4 flex flex-col justify-center">
        <div className="portal-stage-grid">
          <div className="portal-stage-tagline select-none">
            <h2 className="max-w-lg text-2xl sm:text-[25px] lg:text-[32px] font-bold tracking-tight leading-[1.14] text-[var(--text-primary)] text-balance-heading">
              {t('login.tagline')}
            </h2>
          </div>

          <div aria-hidden="true" className="portal-stage-spacer" />

          <div className="portal-stage-card flex flex-col gap-3 pointer-events-auto">
            {currentStep === 'checking' ? (
              <div className="portal-3d-card sm:rounded-2xl p-0 sm:p-5 lg:p-7 min-h-[248px] flex items-center justify-center animate-page-enter">
                <HarbourLoader
                  variant="panel"
                  label={t('login.checkingStatus')}
                  testId="login-checking-loader"
                />
              </div>
            ) : currentStep === 'setup' ? (
              <div key="setup-view" className={transitionClass}>
                <LoginSetupForm
                  onSwitchToSignIn={(prefillPhone, alreadyInit) => {
                    setSetupStatus('initialized');
                    if (alreadyInit) {
                      setAlreadyInitializedNotice(true);
                    }
                    if (prefillPhone) {
                      onChangePhoneInput(prefillPhone);
                    }
                  }}
                  onFirstRunComplete={
                    onFirstRunComplete
                      ? async (payload) => {
                          setSetupStatus('initialized');
                          await onFirstRunComplete(payload);
                        }
                      : undefined
                  }
                />
              </div>
            ) : (
              <section
                aria-labelledby="login-title"
                className="portal-3d-card sm:rounded-2xl p-0 sm:p-5 lg:p-7 flex flex-col gap-4 sm:gap-5"
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h1
                      id="login-title"
                      className="text-2xl font-bold tracking-tight text-[var(--text-primary)] text-balance-heading"
                    >
                      {t('login.welcome')}
                    </h1>
                    <p className="mt-1.5 text-sm text-[var(--text-secondary)]">
                      {otpStep ? t('login.otpHint') : t('login.subtitle')}
                    </p>
                  </div>
                  <span className="shrink-0 pt-1 text-[11px] font-semibold tabular-nums text-[var(--text-muted)] whitespace-nowrap">
                    {otpStep ? t('login.stepOtp') : t('login.stepPhone')}
                  </span>
                </div>

                {!isOnline && (
                  <div
                    role="status"
                    data-testid="login-offline-banner"
                    className="flex items-center gap-2 rounded-xl border border-[var(--warning)]/40 bg-[var(--warning-bg)] px-3.5 py-2.5 text-xs font-medium text-[var(--warning)]"
                  >
                    <WifiOff className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{t('login.offlineBanner')}</span>
                  </div>
                )}

                {loginNotice && !errorMeta && (
                  <Toast
                    tone={loginNotice === 'session_expired' ? 'warn' : 'info'}
                    title={
                      loginNotice === 'session_expired'
                        ? t('login.sessionExpiredTitle')
                        : t('login.signedOutTitle')
                    }
                    message={
                      loginNotice === 'session_expired'
                        ? t('login.sessionExpiredMessage')
                        : t('login.signedOutMessage')
                    }
                    {...(onDismissLoginNotice ? { onDismiss: onDismissLoginNotice } : {})}
                  />
                )}

                {alreadyInitializedNotice && !errorMeta && (
                  <Toast
                    tone="warn"
                    title={t('login.setupAlreadyInitTitle')}
                    message={t('login.setupAlreadyInitMessage')}
                    onDismiss={() => setAlreadyInitializedNotice(false)}
                  />
                )}

                {errorMeta && (
                  <Toast
                    tone={errorMeta.tone}
                    title={errorMeta.title}
                    message={errorMeta.message}
                    onDismiss={onDismissAuthError}
                  />
                )}

                {!otpStep ? (
                  <form
                    key="phone-step"
                    onSubmit={(e) => void handlePhoneSubmit(e)}
                    noValidate
                    className={`flex flex-col gap-4 ${transitionClass}`}
                  >
                    <div className="portal-login-form">
                      <div className="portal-login-phone">
                        <TactileInput3D
                          label={t('login.phoneLabel')}
                          hint={t('login.phoneHint')}
                          error={phoneErrorKey ? t(`login.${phoneErrorKey}`) : undefined}
                          mono
                          type="tel"
                          inputMode="tel"
                          autoComplete="tel"
                          autoFocus
                          placeholder="+91 98765 43210"
                          leadingIcon={<Phone className="w-4 h-4" />}
                          value={phoneInput}
                          disabled={authBusy}
                          onChange={(e) => {
                            if (phoneErrorKey) setPhoneErrorKey(null);
                            onChangePhoneInput(e.target.value);
                          }}
                        />
                      </div>
                      <div className="portal-login-submit">
                        <TactileButton3D
                          type="submit"
                          loading={authBusy}
                          disabled={authBusy || !isOnline}
                        >
                          {authBusy ? t('login.sendingCode') : t('login.sendCode')}
                        </TactileButton3D>
                      </div>
                    </div>

                    <p className="text-xs text-[var(--text-muted)] leading-relaxed pt-1 border-t border-[var(--border-hair)]">
                      {t('login.help')}
                    </p>
                  </form>
                ) : (
                  <form
                    key="otp-step"
                    onSubmit={(e) => void handleOtpSubmit(e)}
                    noValidate
                    className={`flex flex-col gap-4 ${transitionClass}`}
                  >
                    <div className="flex items-center justify-between gap-3 rounded-xl bg-[var(--bg-tint)] border border-[var(--border-hair)] px-3.5 py-2.5">
                      <div className="min-w-0">
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          {t('login.codeSentTo')}
                        </div>
                        <div className="font-mono-code text-sm font-bold text-[var(--text-primary)] truncate tabular-nums">
                          {phoneInput}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={authBusy}
                        onClick={() => {
                          setEditingNumber(true);
                          setOtpErrorKey(null);
                          onDismissAuthError();
                          onDismissAuthSuccess();
                          onChangeOtpInput('');
                        }}
                        className="harbour-press shrink-0 min-h-[38px] px-2.5 rounded-lg text-xs font-semibold text-[var(--brand)] hover:bg-[var(--brand-soft)] cursor-pointer disabled:opacity-50"
                      >
                        {t('login.changeNumber')}
                      </button>
                    </div>

                    <OtpKeycapSlots
                      label={t('login.otpLabel')}
                      value={otpInput}
                      error={otpErrorKey ? t(`login.${otpErrorKey}`) : undefined}
                      shakeKey={shakeKey}
                      disabled={authBusy}
                      autoFocus
                      onChange={(digits) => {
                        if (otpErrorKey) setOtpErrorKey(null);
                        onChangeOtpInput(digits);
                      }}
                    />

                    {devEchoOtp && isDevSandbox && (
                      <p className="text-xs rounded-xl bg-[var(--info-bg)] text-[var(--info)] px-3.5 py-2">
                        {t('login.devCodeLabel')}:{' '}
                        <span className="font-mono-code font-bold tabular-nums">{devEchoOtp}</span>
                      </p>
                    )}

                    <TactileButton3D
                      type="submit"
                      loading={authBusy}
                      disabled={authBusy || !isOnline}
                      icon={<Lock className="w-4 h-4" />}
                    >
                      {authBusy ? t('login.verifying') : t('login.verify')}
                    </TactileButton3D>

                    <div className="flex items-center justify-between gap-2 pt-1 border-t border-[var(--border-hair)]">
                      <span className="text-[11.5px] text-[var(--text-muted)]">
                        {resendSecondsLeft > 0
                          ? `${t('login.resendIn')} ${resendSecondsLeft}s`
                          : ''}
                      </span>
                      <button
                        type="button"
                        disabled={authBusy || resendSecondsLeft > 0 || !isOnline}
                        onClick={() => void handleResendOtp()}
                        className="harbour-press min-h-[36px] inline-flex items-center gap-1.5 px-2.5 rounded-lg text-xs font-semibold text-[var(--brand)] hover:bg-[var(--brand-soft)] cursor-pointer disabled:text-[var(--text-muted)] disabled:cursor-not-allowed disabled:hover:bg-transparent"
                      >
                        <RotateCw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        <span>{t('login.resendCode')}</span>
                      </button>
                    </div>
                  </form>
                )}
              </section>
            )}
          </div>
        </div>
      </main>
    </div>
  );
};
