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
    <div className="min-h-screen min-h-[100dvh] flex flex-col lg:grid lg:grid-cols-12 bg-[var(--bg-app)] text-[var(--text-primary)]">
      {/* Left Brand Panel (Desktop 5 cols) / Top Hero Header (Mobile & Tablet) */}
      <header className="lg:col-span-5 harbour-hero-gradient text-white rounded-b-[28px] lg:rounded-none px-6 pt-[calc(20px+env(safe-area-inset-top))] pb-14 sm:pb-16 lg:py-12 lg:px-10 xl:px-12 flex flex-col items-center lg:items-start lg:justify-between">
        <div className="w-full max-w-[460px] lg:max-w-none flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <span className="w-9 h-9 rounded-[var(--radius-control)] bg-white text-[var(--brand)] inline-flex items-center justify-center shadow-md">
              <MaritimeCrestSvgEmblem size={30} className="shadow-none" />
            </span>
            <div>
              <span className="text-lg font-extrabold tracking-tight text-white block leading-none">
                HarbourOS
              </span>
              <span className="hidden lg:block text-[11px] font-medium text-[var(--hero-ink-soft)] mt-0.5">
                {t('login.harbour')}
              </span>
            </div>
          </div>
        </div>

        <div className="w-full max-w-[420px] flex flex-col items-center lg:items-start mt-5 lg:mt-0">
          <DawnHarbourHeroScene className="opacity-95 lg:w-[260px]" />
          <p className="mt-4 lg:hidden text-[11px] font-semibold tracking-[0.08em] text-[var(--hero-ink-soft)]">
            {t('login.harbour')}
          </p>
          <h2 className="mt-1.5 lg:mt-6 max-w-[360px] text-center lg:text-left text-[15px] lg:text-[24px] font-semibold lg:font-bold leading-snug tracking-[-0.02em] text-white text-balance-heading">
            {t('login.tagline')}
          </h2>

          <dl className="hidden lg:grid grid-cols-1 gap-3.5 mt-8 pt-6 border-t border-white/15 w-full text-left">
            <div>
              <dt className="text-[12.5px] font-semibold text-white">
                Act 16 Double-Entry Clearing
              </dt>
              <dd className="text-[12px] text-[var(--hero-ink-sub)] mt-0.5 leading-relaxed">
                Exact 95 / 5 statutory settlement waterfall with SHA-256 hash-chained audit integrity.
              </dd>
            </div>
            <div>
              <dt className="text-[12.5px] font-semibold text-white">
                Dockside Offline Queue & Live Scale Sync
              </dt>
              <dd className="text-[12px] text-[var(--hero-ink-sub)] mt-0.5 leading-relaxed">
                Capture crate weights and auction hammer bids on the quay with automatic replay.
              </dd>
            </div>
            <div>
              <dt className="text-[12.5px] font-semibold text-white">
                Dual-Key Governance & Role Isolation
              </dt>
              <dd className="text-[12px] text-[var(--hero-ink-sub)] mt-0.5 leading-relaxed">
                Row-level tenant isolation across weighing, QC, pit pad, clearing, and passbooks.
              </dd>
            </div>
          </dl>
        </div>

        <p className="hidden lg:flex items-center gap-2 text-[11.5px] text-[var(--hero-ink-soft)]">
          <ShieldCheck className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>Kerala Marine Fishing Regulation · Statutory Clearing Engine</span>
        </p>
      </header>

      {/* Right Workspace Entry Panel (Desktop 7 cols) / Overlapping Card (Mobile) */}
      <main className="flex-1 lg:col-span-7 w-full max-w-[460px] lg:max-w-none mx-auto -mt-8 lg:mt-0 px-4 sm:px-6 lg:px-12 pb-[calc(24px+env(safe-area-inset-bottom))] lg:py-10 flex flex-col items-center justify-start lg:justify-center gap-4">
        <div className="w-full max-w-[448px] flex flex-col gap-4 animate-workspace-enter">
          {setupStatus === 'needs_setup' ? (
            <section
              aria-labelledby="setup-title"
              className="rounded-[var(--radius-hero)] lg:rounded-[20px] bg-[var(--bg-surface)] border border-[var(--border-hair)] shadow-[var(--shadow-overlay)] lg:shadow-[var(--shadow-card)] p-5 sm:p-7 flex flex-col gap-5"
            >
              <div>
                <h1 id="setup-title" className="text-[22px] sm:text-[24px] font-bold tracking-[-0.025em] text-[var(--text-primary)] text-balance-heading">
                  Initialize Your Harbour
                </h1>
                <p className="mt-1.5 text-[13px] text-[var(--text-secondary)] leading-relaxed">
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
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                  <div className="sm:col-span-2">
                    <Input
                      label="Fishing Harbour Name"
                      dockSize
                      placeholder="e.g. Cochin Fisheries Harbour"
                      value={harbourNameEn}
                      onChange={(e) => setHarbourNameEn(e.target.value)}
                      required
                    />
                  </div>
                  <Input
                    label="Short Code (2–6)"
                    dockSize
                    mono
                    maxLength={6}
                    placeholder="e.g. KCH"
                    value={shortCode}
                    onChange={(e) => setShortCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
                    required
                  />
                </div>
                <Input
                  label="Primary Administrator Name"
                  dockSize
                  placeholder="Full name"
                  value={adminFullName}
                  onChange={(e) => setAdminFullName(e.target.value)}
                  required
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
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
                    placeholder="4+ digit PIN"
                    value={supervisorPin}
                    onChange={(e) => setSupervisorPin(e.target.value)}
                    required
                  />
                </div>
                <Button
                  type="submit"
                  variant="primary"
                  size="dock"
                  className="w-full mt-1 min-h-[44px]"
                  loading={setupBusy}
                  disabled={setupBusy}
                  icon={<Anchor className="w-4 h-4" />}
                >
                  {setupBusy ? 'Initializing Harbour…' : 'Initialize Harbour & Sign In'}
                </Button>
              </form>

              <p className="flex items-start gap-2 text-xs text-[var(--text-muted)] pt-1 border-t border-[var(--border-hair)]">
                <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-[var(--decor-aqua)]" aria-hidden="true" />
                <span>
                  Zero pre-loaded sample data. All masterdata, lots, and ledger journals start clean for your harbour.
                </span>
              </p>
            </section>
          ) : (
            <section
              aria-labelledby="login-title"
              className="rounded-[var(--radius-hero)] lg:rounded-[20px] bg-[var(--bg-surface)] border border-[var(--border-hair)] shadow-[var(--shadow-overlay)] lg:shadow-[var(--shadow-card)] p-5 sm:p-7 flex flex-col gap-5"
            >
              <div>
                <h1 id="login-title" className="text-[22px] sm:text-[24px] font-bold tracking-[-0.025em] text-[var(--text-primary)] text-balance-heading">
                  {t('login.welcome')}
                </h1>
                <p className="mt-1.5 text-[13px] text-[var(--text-secondary)] leading-relaxed">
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
                  key="phone-step"
                  onSubmit={(e) => {
                    setEditingNumber(false);
                    void onRequestOtp(e);
                  }}
                  className="flex flex-col gap-4 animate-tab-panel-in"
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
                    className="w-full min-h-[44px]"
                    icon={<MessageSquareText className="w-4 h-4" />}
                  >
                    {t('login.sendCode')}
                  </Button>
                </form>
              ) : (
                <form
                  key="otp-step"
                  onSubmit={(e) => void onVerifyOtp(e)}
                  className="flex flex-col gap-4 animate-tab-panel-in"
                >
                  <div className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] bg-[var(--bg-tint)] border border-[var(--border-hair)] px-3.5 py-2.5">
                    <div className="min-w-0">
                      <div className="text-[11.5px] text-[var(--text-secondary)]">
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
                      className="harbour-press shrink-0 min-h-[40px] px-2.5 rounded-[var(--radius-control)] text-xs font-semibold text-[var(--brand)] hover:bg-[var(--brand-soft)] cursor-pointer"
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
                    className="w-full min-h-[44px]"
                    icon={<ArrowRight className="w-4 h-4" />}
                  >
                    {t('login.verify')}
                  </Button>
                </form>
              )}

              <p className="flex items-start gap-2 text-xs text-[var(--text-muted)] pt-1 border-t border-[var(--border-hair)]">
                <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-[var(--decor-aqua)]" aria-hidden="true" />
                <span>{t('login.help')}</span>
              </p>
            </section>
          )}

          {user && (
            <button
              type="button"
              onClick={onBackToWorkspace}
              className="harbour-press self-center min-h-[44px] inline-flex items-center gap-1.5 px-3 rounded-[var(--radius-control)] text-sm font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--tint-hover)] cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" /> {t('login.backToWorkspace')}
            </button>
          )}
        </div>
      </main>
    </div>
  );
};
