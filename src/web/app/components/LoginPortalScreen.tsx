import React, { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { MaritimeCrestSvgEmblem, Toast } from '@web/ui/index.tsx';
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
      setSetupError('Enter a harbour name.');
      return;
    }
    if (!/^[A-Z0-9]{2,6}$/.test(normalizedCode)) {
      setSetupError('Short code must be 2–6 letters or digits (e.g. KCH).');
      return;
    }
    if (trimmedAdmin.length < 2) {
      setSetupError('Enter the admin name.');
      return;
    }
    if (!/^\+[1-9][0-9]{7,14}$/.test(normalizedPhone)) {
      setSetupError('Enter a valid E.164 mobile number (e.g. +919847000001).');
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
      const msg = err instanceof Error ? err.message : 'Unable to create harbour.';
      if (/already initialized|ALREADY_INITIALIZED/i.test(msg)) {
        setSetupError(null);
        setSetupStatus('initialized');
        setAlreadyInitializedNotice('Harbour already set up. Sign in with OTP.');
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

      {/* Minimal Top Bar */}
      <header className="relative z-10 w-full max-w-6xl mx-auto px-5 sm:px-8 pt-[calc(18px+env(safe-area-inset-top))] pb-2 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <MaritimeCrestSvgEmblem size={32} />
          <span className="text-base font-bold tracking-tight text-[var(--text-primary)] whitespace-nowrap">
            HarbourOS
          </span>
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

      {/* Main Split Stage */}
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
                className="portal-3d-card rounded-2xl p-6 sm:p-8 min-h-[260px] flex flex-col justify-center gap-4"
              >
                <div className="h-7 w-40 rounded-lg bg-[var(--bg-sunken)] animate-pulse" />
                <div className="h-11 w-full rounded-xl bg-[var(--bg-sunken)] animate-pulse mt-2" />
                <div className="h-11 w-full rounded-xl bg-[var(--bg-sunken)] animate-pulse" />
              </div>
            ) : setupStatus === 'needs_setup' ? (
              <section
                aria-labelledby="setup-title"
                className="portal-3d-card rounded-2xl p-6 sm:p-8 flex flex-col gap-5"
              >
                <h1
                  id="setup-title"
                  className="text-xl sm:text-2xl font-bold tracking-tight text-[var(--text-primary)] text-balance-heading"
                >
                  Set up your harbour
                </h1>

                {setupError && (
                  <Toast
                    tone="danger"
                    title="Check details"
                    message={setupError}
                    onDismiss={() => setSetupError(null)}
                  />
                )}

                <form onSubmit={(e) => void handleFirstRunSubmit(e)} className="flex flex-col gap-3.5">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                    <div className="sm:col-span-2">
                      <TactileInput3D
                        label="Harbour name"
                        placeholder="Cochin Fisheries Harbour"
                        value={harbourNameEn}
                        onChange={(e) => setHarbourNameEn(e.target.value)}
                        required
                      />
                    </div>
                    <TactileInput3D
                      label="Code"
                      mono
                      maxLength={6}
                      placeholder="KCH"
                      value={shortCode}
                      onChange={(e) => setShortCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
                      required
                    />
                  </div>
                  <TactileInput3D
                    label="Admin name"
                    placeholder="Full name"
                    value={adminFullName}
                    onChange={(e) => setAdminFullName(e.target.value)}
                    required
                  />
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                    <TactileInput3D
                      label="Mobile number"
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
                      mono
                      type="password"
                      inputMode="numeric"
                      minLength={4}
                      placeholder="4+ digits"
                      value={supervisorPin}
                      onChange={(e) => setSupervisorPin(e.target.value)}
                      required
                    />
                  </div>
                  <TactileButton3D
                    type="submit"
                    loading={setupBusy}
                    disabled={setupBusy}
                    className="mt-1"
                  >
                    {setupBusy ? 'Creating harbour…' : 'Create harbour'}
                  </TactileButton3D>
                </form>

                <div className="flex items-center justify-end pt-3 border-t border-[var(--border-hair)]">
                  <button
                    type="button"
                    onClick={() => {
                      setSetupError(null);
                      setSetupStatus('initialized');
                    }}
                    className="text-xs font-semibold text-[var(--brand)] hover:underline cursor-pointer whitespace-nowrap"
                  >
                    Already set up? Sign in →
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
                  <p className="mt-1 text-xs sm:text-sm text-[var(--text-secondary)]">
                    {t('login.subtitle')}
                  </p>
                </div>

                {alreadyInitializedNotice && !authError && (
                  <Toast
                    tone="warn"
                    title="Already initialized"
                    message={alreadyInitializedNotice}
                    onDismiss={() => setAlreadyInitializedNotice(null)}
                  />
                )}

                {authError && (
                  <Toast
                    tone="danger"
                    title="Sign-in failed"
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
                      mono
                      type="tel"
                      inputMode="tel"
                      autoComplete="tel"
                      placeholder="+91 98765 43210"
                      value={phoneInput}
                      onChange={(e) => onChangePhoneInput(e.target.value)}
                    />
                    <TactileButton3D type="submit">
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
                        OTP: <span className="font-mono-code font-bold">{devEchoOtp}</span>
                      </p>
                    )}

                    <TactileButton3D type="submit">
                      {t('login.verify')}
                    </TactileButton3D>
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
