import React, { useEffect, useState } from 'react';
import { Anchor, ArrowLeft, ArrowRight, KeyRound, MessageSquareText, QrCode, ShieldCheck, Smartphone } from 'lucide-react';
import { FisherVesselPassbookIcon, MaritimeCrestSvgEmblem, Toast } from '@web/ui/index.tsx';
import { useI18n } from '@web/i18n/index.tsx';
import { apiRequest, type SessionUser } from '@web/lib/api.ts';
import {
  FluidOceanBackdrop,
  Harbour3DStage,
  OtpKeycapSlots,
  TactileButton3D,
  TactileInput3D,
} from './Portal3DPrimitives.tsx';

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
  onRequestOtp: (e: React.FormEvent) => Promise<void>;
  onVerifyOtp: (e: React.FormEvent) => Promise<void>;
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
  onRequestOtp,
  onVerifyOtp,
  onBackToWorkspace,
  onFirstRunComplete,
}) => {
  const isDevSandbox = !import.meta.env.PROD;
  const { t } = useI18n();
  const [editingNumber, setEditingNumber] = useState(false);
  const otpStep = (Boolean(authSuccess) || Boolean(devEchoOtp)) && !editingNumber;

  const [setupStatus, setSetupStatus] = useState<'checking' | 'needs_setup' | 'initialized'>('checking');
  const [harbourNameEn, setHarbourNameEn] = useState('');
  const [shortCode, setShortCode] = useState('');
  const [adminFullName, setAdminFullName] = useState('');
  const [adminPhoneE164, setAdminPhoneE164] = useState('+91');
  const [supervisorPin, setSupervisorPin] = useState('');
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [alreadyInitializedNotice, setAlreadyInitializedNotice] = useState<string | null>(null);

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

  const handleFirstRunSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setSetupError(null);
    const trimmedName = harbourNameEn.trim();
    const normalizedCode = shortCode.trim().toUpperCase();
    const trimmedAdmin = adminFullName.trim();
    const normalizedPhone = adminPhoneE164.replace(/\s+/g, '');
    const trimmedPin = supervisorPin.trim();

    if (trimmedName.length < 2) {
      setSetupError('Enter the fishing harbour name (at least 2 characters).');
      return;
    }
    if (!/^[A-Z0-9]{2,6}$/.test(normalizedCode)) {
      setSetupError('Short code must be 2 to 6 uppercase letters or digits (e.g. KCH, BYP).');
      return;
    }
    if (trimmedAdmin.length < 2) {
      setSetupError('Enter the primary administrator name.');
      return;
    }
    if (!/^\+[1-9][0-9]{7,14}$/.test(normalizedPhone)) {
      setSetupError('Enter mobile number in E.164 format (e.g. +919847000001).');
      return;
    }
    if (trimmedPin.length < 4) {
      setSetupError('Supervisor PIN must be at least 4 characters.');
      return;
    }

    setSetupBusy(true);
    try {
      const res = await apiRequest<{
        accessToken: string;
        user: SessionUser;
        tenant: { tenantId: string; tenantName: string; shortCode: string };
      }>('/api/v1/setup/bootstrap', {
        method: 'POST',
        body: {
          harbourNameEn: trimmedName,
          shortCode: normalizedCode,
          adminFullName: trimmedAdmin,
          adminPhoneE164: normalizedPhone,
          supervisorPin: trimmedPin,
        },
      });
      setSetupStatus('initialized');
      if (onFirstRunComplete) {
        await onFirstRunComplete({
          accessToken: res.accessToken,
          user: res.user,
          tenantId: res.tenant.tenantId,
          tenantName: res.tenant.tenantName,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to initialize harbour.';
      if (/already initialized|ALREADY_INITIALIZED/i.test(msg)) {
        setSetupError(null);
        setSetupStatus('initialized');
        setAlreadyInitializedNotice(
          'This harbour is already initialized. Sign in below with an active operator mobile OTP.'
        );
        if (/^\+[1-9][0-9]{7,14}$/.test(normalizedPhone)) {
          onChangePhoneInput(normalizedPhone);
        }
      } else {
        setSetupError(msg);
      }
    } finally {
      setSetupBusy(false);
    }
  };

  return (
    <div className="portal-fluid-canvas relative min-h-screen min-h-[100dvh] flex flex-col text-[var(--text-primary)] overflow-x-clip">
      <FluidOceanBackdrop />

      {/* Minimal Floating Top Bar */}
      <header className="relative z-10 w-full max-w-6xl mx-auto px-5 sm:px-8 pt-[calc(18px+env(safe-area-inset-top))] pb-2 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <MaritimeCrestSvgEmblem size={40} className="drop-shadow-sm" />
          <div className="leading-tight">
            <span className="text-base font-extrabold tracking-tight text-[var(--text-primary)] block">
              HarbourOS
            </span>
            <span className="text-[11px] font-medium text-[var(--text-muted)] block">
              {t('login.harbour')}
            </span>
          </div>
        </div>
        {user && (
          <button
            type="button"
            onClick={onBackToWorkspace}
            className="harbour-press min-h-[40px] inline-flex items-center gap-1.5 px-3 rounded-xl text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-white/75 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" /> {t('login.backToWorkspace')}
          </button>
        )}
      </header>

      {/* Centered Fluid 3D Stage & Tactile Entry Surface */}
      <main className="relative z-10 flex-1 w-full max-w-6xl mx-auto px-4 sm:px-8 pt-6 pb-[calc(44px+env(safe-area-inset-bottom))] sm:py-8 flex items-center justify-center">
        <div className="w-full grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-center">
          <div className="hidden lg:block lg:col-span-6">
            <Harbour3DStage tagline={t('login.tagline')} />
          </div>

          <div className="lg:col-span-6 w-full max-w-md mx-auto flex flex-col gap-4 animate-workspace-enter">
            {setupStatus === 'checking' ? (
              <div
                aria-busy="true"
                aria-label="Checking harbour status"
                className="portal-3d-card rounded-2xl p-6 sm:p-8 min-h-[296px] flex flex-col justify-center gap-4"
              >
                <div className="h-7 w-44 rounded-lg bg-[var(--bg-sunken)] animate-pulse" />
                <div className="h-4 w-64 rounded bg-[var(--bg-sunken)] animate-pulse" />
                <div className="h-11 w-full rounded-xl bg-[var(--bg-sunken)] animate-pulse mt-2" />
                <div className="h-11 w-full rounded-xl bg-[var(--bg-sunken)] animate-pulse" />
              </div>
            ) : setupStatus === 'needs_setup' ? (
              <section
                aria-labelledby="setup-title"
                className="portal-3d-card rounded-2xl p-6 sm:p-8 flex flex-col gap-5"
              >
                <div>
                  <h1
                    id="setup-title"
                    className="text-xl sm:text-2xl font-bold tracking-tight text-[var(--text-primary)] text-balance-heading"
                  >
                    Initialize Your Harbour
                  </h1>
                  <p className="mt-1.5 text-xs sm:text-sm text-[var(--text-secondary)] leading-relaxed">
                    Create your first fishing harbour tenant and primary administrator account.
                  </p>
                </div>

                {setupError && (
                  <Toast
                    tone="danger"
                    title="Setup validation failed"
                    message={setupError}
                    onDismiss={() => setSetupError(null)}
                  />
                )}

                <form onSubmit={(e) => void handleFirstRunSubmit(e)} className="flex flex-col gap-3.5">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                    <div className="sm:col-span-2">
                      <TactileInput3D
                        label="Fishing Harbour Name"
                        leadingIcon={<Anchor className="w-4 h-4" />}
                        placeholder="e.g. Cochin Fisheries Harbour"
                        value={harbourNameEn}
                        onChange={(e) => setHarbourNameEn(e.target.value)}
                        required
                      />
                    </div>
                    <TactileInput3D
                      label="Short Code"
                      leadingIcon={<QrCode className="w-4 h-4" />}
                      mono
                      maxLength={6}
                      placeholder="KCH"
                      value={shortCode}
                      onChange={(e) => setShortCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
                      required
                    />
                  </div>
                  <TactileInput3D
                    label="Primary Administrator Name"
                    leadingIcon={<FisherVesselPassbookIcon size={16} />}
                    placeholder="Full name"
                    value={adminFullName}
                    onChange={(e) => setAdminFullName(e.target.value)}
                    required
                  />
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                    <TactileInput3D
                      label="Administrator Mobile"
                      leadingIcon={<Smartphone className="w-4 h-4" />}
                      mono
                      type="tel"
                      inputMode="tel"
                      placeholder="+919847000001"
                      value={adminPhoneE164}
                      onChange={(e) => setAdminPhoneE164(e.target.value)}
                      required
                    />
                    <TactileInput3D
                      label="Supervisor PIN"
                      leadingIcon={<KeyRound className="w-4 h-4" />}
                      mono
                      type="password"
                      inputMode="numeric"
                      minLength={4}
                      placeholder="4+ digit PIN"
                      value={supervisorPin}
                      onChange={(e) => setSupervisorPin(e.target.value)}
                      required
                    />
                  </div>
                  <TactileButton3D
                    type="submit"
                    loading={setupBusy}
                    disabled={setupBusy}
                    icon={<Anchor className="w-4 h-4" />}
                    className="mt-1"
                  >
                    {setupBusy ? 'Initializing Harbour…' : 'Initialize Harbour & Sign In'}
                  </TactileButton3D>
                </form>

                <div className="flex items-start justify-between gap-3 pt-3 border-t border-[var(--border-hair)]">
                  <p className="flex items-start gap-2 text-xs text-[var(--text-muted)]">
                    <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-[var(--decor-aqua)]" aria-hidden="true" />
                    <span>Zero sample data preloaded. Every journal starts clean for your harbour.</span>
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setSetupError(null);
                      setSetupStatus('initialized');
                    }}
                    className="shrink-0 text-xs font-semibold text-[var(--brand)] hover:underline cursor-pointer whitespace-nowrap"
                  >
                    Sign in with OTP →
                  </button>
                </div>
              </section>
            ) : (
              <section
                aria-labelledby="login-title"
                className="portal-3d-card rounded-2xl p-6 sm:p-8 flex flex-col gap-5"
              >
                <div>
                  <h1
                    id="login-title"
                    className="text-xl sm:text-2xl font-bold tracking-tight text-[var(--text-primary)] text-balance-heading"
                  >
                    {t('login.welcome')}
                  </h1>
                  <p className="mt-1.5 text-xs sm:text-sm text-[var(--text-secondary)] leading-relaxed">
                    {t('login.subtitle')}
                  </p>
                </div>

                {alreadyInitializedNotice && !authError && (
                  <Toast
                    tone="warn"
                    title="Harbour already initialized"
                    message={alreadyInitializedNotice}
                    onDismiss={() => setAlreadyInitializedNotice(null)}
                  />
                )}

                {authError && (
                  <Toast
                    tone="danger"
                    title="Couldn't sign you in"
                    message={authError}
                    onDismiss={onDismissAuthError}
                  />
                )}

                {!otpStep ? (
                  <form
                    key="phone-step"
                    onSubmit={(e) => {
                      setEditingNumber(false);
                      void onRequestOtp(e);
                    }}
                    className="flex flex-col gap-4 animate-tab-panel-in"
                  >
                    <TactileInput3D
                      label={t('login.phoneLabel')}
                      leadingIcon={<Smartphone className="w-4 h-4" />}
                      mono
                      type="tel"
                      inputMode="tel"
                      autoComplete="tel"
                      placeholder="+91 98765 43210"
                      value={phoneInput}
                      onChange={(e) => onChangePhoneInput(e.target.value)}
                      hint={t('login.phoneHint')}
                    />
                    <TactileButton3D
                      type="submit"
                      icon={<MessageSquareText className="w-4 h-4" />}
                    >
                      {t('login.sendCode')}
                    </TactileButton3D>
                  </form>
                ) : (
                  <form
                    key="otp-step"
                    onSubmit={(e) => void onVerifyOtp(e)}
                    className="flex flex-col gap-4 animate-tab-panel-in"
                  >
                    <div className="flex items-center justify-between gap-3 rounded-xl bg-[var(--bg-tint)] border border-[var(--border-hair)] px-3.5 py-2.5">
                      <div className="min-w-0">
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          {t('login.codeSentTo')}
                        </div>
                        <div className="font-mono-code text-sm font-bold text-[var(--text-primary)] truncate">
                          {phoneInput}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingNumber(true);
                          onDismissAuthSuccess();
                          onChangeOtpInput('');
                        }}
                        className="harbour-press shrink-0 min-h-[38px] px-2.5 rounded-lg text-xs font-semibold text-[var(--brand)] hover:bg-[var(--brand-soft)] cursor-pointer"
                      >
                        {t('login.changeNumber')}
                      </button>
                    </div>

                    <OtpKeycapSlots
                      label={t('login.otpLabel')}
                      value={otpInput}
                      onChange={onChangeOtpInput}
                    />

                    {devEchoOtp && (isDevSandbox || devEchoOtp.length > 0) && (
                      <p className="text-xs rounded-xl bg-[var(--info-bg)] text-[var(--info)] px-3.5 py-2">
                        Local OTP code: <span className="font-mono-code font-bold">{devEchoOtp}</span>
                      </p>
                    )}

                    <TactileButton3D
                      type="submit"
                      icon={<ArrowRight className="w-4 h-4" />}
                    >
                      {t('login.verify')}
                    </TactileButton3D>
                  </form>
                )}

                <p className="flex items-start gap-2 text-xs text-[var(--text-muted)] pt-3 border-t border-[var(--border-hair)]">
                  <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-[var(--decor-aqua)]" aria-hidden="true" />
                  <span>{t('login.help')}</span>
                </p>
              </section>
            )}
          </div>
        </div>
      </main>
    </div>
  );
};
