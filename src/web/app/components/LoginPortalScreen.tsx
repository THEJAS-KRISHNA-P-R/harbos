import React, { useEffect, useState } from 'react';
import { Anchor, ArrowLeft, ArrowRight, MessageSquareText, ShieldCheck } from 'lucide-react';
import {
  Button,
  Input,
  Toast,
  MaritimeCrestSvgEmblem,
  DawnHarbourHeroScene,
} from '@web/ui/index.tsx';
import { useI18n } from '@web/i18n/index.tsx';
import { apiRequest, type SessionUser } from '@web/lib/api.ts';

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

  // First-run zero-seed initialization detection
  const [setupStatus, setSetupStatus] = useState<'checking' | 'needs_setup' | 'initialized'>('checking');
  const [harbourNameEn, setHarbourNameEn] = useState('');
  const [shortCode, setShortCode] = useState('');
  const [adminFullName, setAdminFullName] = useState('');
  const [adminPhoneE164, setAdminPhoneE164] = useState('+91');
  const [supervisorPin, setSupervisorPin] = useState('');
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);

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
      setSetupError(err instanceof Error ? err.message : 'Unable to initialize harbour.');
    } finally {
      setSetupBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[var(--bg-app)] text-[var(--text-primary)]">
      {/* Hero: Maritime Navy Elevated Portal Header */}
      <header className="harbour-hero-gradient text-white rounded-b-[32px] px-5 pt-[calc(18px+env(safe-area-inset-top))] pb-14 sm:pb-16 flex flex-col items-center">
        <div className="w-full max-w-[460px] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <span className="w-9 h-9 rounded-[var(--radius-control)] bg-white text-[var(--brand)] inline-flex items-center justify-center shadow-md">
              <MaritimeCrestSvgEmblem size={30} className="shadow-none" />
            </span>
            <span className="text-lg font-extrabold tracking-tight text-white">
              HarbourOS
            </span>
          </div>
        </div>
        <DawnHarbourHeroScene className="mt-5 opacity-95" />
        <p className="mt-4 text-[11px] font-bold uppercase tracking-[0.14em] text-[var(--hero-ink-soft)]">
          {t('login.harbour')}
        </p>
        <p className="mt-1.5 max-w-[320px] text-center text-[15px] font-medium leading-snug text-white">
          {t('login.tagline')}
        </p>
      </header>

      {/* Sign-in / First-Run Setup sheet overlaps the hero */}
      <main className="flex-1 w-full max-w-[460px] mx-auto -mt-8 px-4 pb-[calc(24px+env(safe-area-inset-bottom))] flex flex-col gap-4">
        {setupStatus === 'needs_setup' ? (
          <section
            aria-labelledby="setup-title"
            className="rounded-[28px] bg-[var(--bg-surface)] border border-[var(--border-hair)] shadow-[var(--shadow-overlay)] p-5 sm:p-6 flex flex-col gap-5"
          >
            <div>
              <h1 id="setup-title" className="text-2xl font-bold tracking-tight">
                Initialize Your Harbour
              </h1>
              <p className="mt-1 text-sm text-[var(--text-secondary)]">
                Create your first fishing harbour tenant and primary administrator account. This setup locks permanently once completed.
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
              <Input
                label="Fishing Harbour Name"
                dockSize
                placeholder="e.g. Cochin Fisheries Harbour"
                value={harbourNameEn}
                onChange={(e) => setHarbourNameEn(e.target.value)}
                required
              />
              <Input
                label="Harbour Short Code (2–6 chars)"
                dockSize
                mono
                maxLength={6}
                placeholder="e.g. KCH"
                value={shortCode}
                onChange={(e) => setShortCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
                required
              />
              <Input
                label="Primary Administrator Name"
                dockSize
                placeholder="Full name"
                value={adminFullName}
                onChange={(e) => setAdminFullName(e.target.value)}
                required
              />
              <Input
                label="Administrator Mobile (E.164)"
                dockSize
                mono
                type="tel"
                inputMode="tel"
                placeholder="+919847000001"
                value={adminPhoneE164}
                onChange={(e) => setAdminPhoneE164(e.target.value)}
                required
              />
              <Input
                label="Supervisor Dual-Key PIN"
                dockSize
                mono
                type="password"
                inputMode="numeric"
                minLength={4}
                placeholder="4+ digit PIN for ledger reversals"
                value={supervisorPin}
                onChange={(e) => setSupervisorPin(e.target.value)}
                required
              />
              <Button
                type="submit"
                variant="primary"
                size="dock"
                className="w-full mt-1"
                disabled={setupBusy}
                icon={<Anchor className="w-4 h-4" />}
              >
                {setupBusy ? 'Initializing Harbour…' : 'Initialize Harbour & Sign In'}
              </Button>
            </form>

            <p className="flex items-start gap-2 text-xs text-[var(--text-muted)]">
              <ShieldCheck className="w-4 h-4 shrink-0 mt-px" aria-hidden="true" />
              <span>
                Zero pre-loaded sample data. All masterdata, lots, and ledger journals start clean for your harbour.
              </span>
            </p>
          </section>
        ) : (
          <section
            aria-labelledby="login-title"
            className="rounded-[28px] bg-[var(--bg-surface)] border border-[var(--border-hair)] shadow-[var(--shadow-overlay)] p-5 sm:p-6 flex flex-col gap-5"
          >
            <div>
              <h1 id="login-title" className="text-2xl font-bold tracking-tight">
                {t('login.welcome')}
              </h1>
              <p className="mt-1 text-sm text-[var(--text-secondary)]">
                {t('login.subtitle')}
              </p>
            </div>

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
                onSubmit={(e) => {
                  setEditingNumber(false);
                  void onRequestOtp(e);
                }}
                className="flex flex-col gap-4"
              >
                <Input
                  label={t('login.phoneLabel')}
                  dockSize
                  mono
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  placeholder="+91 98765 43210"
                  value={phoneInput}
                  onChange={(e) => onChangePhoneInput(e.target.value)}
                  hint={t('login.phoneHint')}
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="dock"
                  className="w-full"
                  icon={<MessageSquareText className="w-4 h-4" />}
                >
                  {t('login.sendCode')}
                </Button>
              </form>
            ) : (
              <form onSubmit={(e) => void onVerifyOtp(e)} className="flex flex-col gap-4">
                <div className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] bg-[var(--bg-tint)] px-3.5 py-3">
                  <div className="min-w-0">
                    <div className="text-xs text-[var(--text-secondary)]">
                      {t('login.codeSentTo')}
                    </div>
                    <div className="font-mono-code text-sm font-bold truncate">{phoneInput}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingNumber(true);
                      onDismissAuthSuccess();
                      onChangeOtpInput('');
                    }}
                    className="shrink-0 min-h-[44px] px-2 text-sm font-semibold text-[var(--brand)] cursor-pointer"
                  >
                    {t('login.changeNumber')}
                  </button>
                </div>
                <Input
                  label={t('login.otpLabel')}
                  dockSize
                  mono
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  placeholder="••••••"
                  value={otpInput}
                  onChange={(e) => onChangeOtpInput(e.target.value.replace(/\D/g, ''))}
                />
                {devEchoOtp && isDevSandbox && (
                  <p className="text-xs rounded-[var(--radius-control)] bg-[var(--info-bg)] text-[var(--info)] px-3 py-2">
                    Local OTP code: <span className="font-mono-code font-bold">{devEchoOtp}</span>
                  </p>
                )}
                <Button
                  type="submit"
                  variant="primary"
                  size="dock"
                  className="w-full"
                  icon={<ArrowRight className="w-4 h-4" />}
                >
                  {t('login.verify')}
                </Button>
              </form>
            )}

            <p className="flex items-start gap-2 text-xs text-[var(--text-muted)]">
              <ShieldCheck className="w-4 h-4 shrink-0 mt-px" aria-hidden="true" />
              <span>{t('login.help')}</span>
            </p>
          </section>
        )}

        {user && (
          <button
            type="button"
            onClick={onBackToWorkspace}
            className="self-center min-h-[44px] inline-flex items-center gap-1.5 px-3 text-sm font-semibold text-[var(--text-secondary)] cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" /> {t('login.backToWorkspace')}
          </button>
        )}
      </main>
    </div>
  );
};
