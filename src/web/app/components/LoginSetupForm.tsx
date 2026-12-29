import React, { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Toast } from '@web/ui/index.tsx';
import { useI18n } from '@web/i18n/index.tsx';
import { apiRequest, type SessionUser } from '@web/lib/api.ts';
import {
  classifyAuthError,
  sanitizeShortCode,
  validateFirstRunSetup,
  type SetupValidationErrorKey,
} from '@web/lib/auth-flow.ts';
import { TactileButton3D, TactileInput3D } from './Portal3DPrimitives.tsx';

export interface LoginSetupFormProps {
  onSwitchToSignIn: (prefillPhone?: string, alreadyInit?: boolean) => void;
  onFirstRunComplete?:
    | ((payload: {
        accessToken: string;
        user: SessionUser;
        tenantId: string;
        tenantName: string;
      }) => Promise<void>)
    | undefined;
}

export const LoginSetupForm: React.FC<LoginSetupFormProps> = ({
  onSwitchToSignIn,
  onFirstRunComplete,
}) => {
  const { t } = useI18n();
  const [harbourNameEn, setHarbourNameEn] = useState('');
  const [shortCode, setShortCode] = useState('');
  const [adminFullName, setAdminFullName] = useState('');
  const [adminPhoneE164, setAdminPhoneE164] = useState('+91');
  const [supervisorPin, setSupervisorPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupErrorKey, setSetupErrorKey] = useState<
    SetupValidationErrorKey | 'networkErrorHint' | 'setupCreateFailed' | null
  >(null);
  const [setupRawError, setSetupRawError] = useState<string | null>(null);

  const setupError = setupErrorKey ? t(`login.${setupErrorKey}`) : setupRawError;
  const clearSetupError = () => {
    setSetupErrorKey(null);
    setSetupRawError(null);
  };

  const handleFirstRunSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    clearSetupError();

    const check = validateFirstRunSetup({
      harbourNameEn,
      shortCode,
      adminFullName,
      adminPhoneE164,
      supervisorPin,
    });
    if (!check.ok) {
      setSetupErrorKey(check.errorKey ?? 'setupCreateFailed');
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
          harbourNameEn: check.normalizedName,
          shortCode: check.normalizedCode,
          adminFullName: check.normalizedAdmin,
          adminPhoneE164: check.normalizedPhone,
          supervisorPin: check.normalizedPin,
        },
      });
      if (onFirstRunComplete) {
        await onFirstRunComplete({
          accessToken: res.accessToken,
          user: res.user,
          tenantId: res.tenant.tenantId,
          tenantName: res.tenant.tenantName,
        });
      } else {
        onSwitchToSignIn(check.normalizedPhone, false);
      }
    } catch (err) {
      if (!(err instanceof Error)) {
        setSetupErrorKey('setupCreateFailed');
        return;
      }
      const kind = classifyAuthError(err.message);
      if (kind === 'already_initialized') {
        onSwitchToSignIn(check.normalizedPhone, true);
      } else if (kind === 'network') {
        setSetupErrorKey('networkErrorHint');
      } else {
        setSetupRawError(err.message);
      }
    } finally {
      setSetupBusy(false);
    }
  };

  return (
    <section
      aria-labelledby="setup-title"
      className="portal-3d-card sm:rounded-2xl p-0 sm:p-5 lg:p-7 flex flex-col gap-3.5 lg:gap-4"
    >
      <div className="portal-setup-card-head">
        <div>
          <h1
            id="setup-title"
            className="text-2xl font-bold tracking-tight text-[var(--text-primary)] text-balance-heading"
          >
            {t('login.setupTitle')}
          </h1>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">
            {t('login.setupSubtitle')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => onSwitchToSignIn()}
          className="portal-setup-alt-inline min-h-[36px] px-1 text-xs font-semibold text-[var(--brand)] hover:underline cursor-pointer whitespace-nowrap"
        >
          {t('login.setupAlreadyLink')} →
        </button>
      </div>

      {setupError && (
        <Toast
          tone="danger"
          title={t('login.checkDetails')}
          message={setupError}
          onDismiss={clearSetupError}
        />
      )}

      <form onSubmit={(e) => void handleFirstRunSubmit(e)} noValidate className="portal-setup-form">
        <div className="portal-setup-r1">
          <div className="portal-setup-harbour">
            <TactileInput3D
              label={t('login.setupHarbourName')}
              placeholder={t('login.setupHarbourPlaceholder')}
              value={harbourNameEn}
              onChange={(e) => setHarbourNameEn(e.target.value)}
              disabled={setupBusy}
              required
            />
          </div>
          <div className="portal-setup-code">
            <TactileInput3D
              label={t('login.setupShortCode')}
              mono
              maxLength={6}
              placeholder={t('login.setupShortCodePlaceholder')}
              value={shortCode}
              onChange={(e) => setShortCode(sanitizeShortCode(e.target.value))}
              disabled={setupBusy}
              required
            />
          </div>
        </div>
        <div className="portal-setup-admin">
          <TactileInput3D
            label={t('login.setupAdminName')}
            placeholder={t('login.setupAdminPlaceholder')}
            autoComplete="name"
            value={adminFullName}
            onChange={(e) => setAdminFullName(e.target.value)}
            disabled={setupBusy}
            required
          />
        </div>
        <div className="portal-setup-r2">
          <div className="portal-setup-phone">
            <TactileInput3D
              label={t('login.phoneLabel')}
              mono
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              placeholder="+919847000001"
              value={adminPhoneE164}
              onChange={(e) => setAdminPhoneE164(e.target.value)}
              disabled={setupBusy}
              required
            />
          </div>
          <div className="portal-setup-pin">
            <TactileInput3D
              label={t('login.setupPin')}
              mono
              type={showPin ? 'text' : 'password'}
              inputMode="numeric"
              minLength={4}
              autoComplete="new-password"
              placeholder={t('login.setupPinPlaceholder')}
              value={supervisorPin}
              onChange={(e) => setSupervisorPin(e.target.value)}
              disabled={setupBusy}
              required
              trailingAction={
                <button
                  type="button"
                  onClick={() => setShowPin((prev) => !prev)}
                  aria-label={showPin ? t('login.setupHidePin') : t('login.setupShowPin')}
                  className="min-w-[40px] min-h-[40px] -mr-2 inline-flex items-center justify-center rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  {showPin ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              }
            />
          </div>
        </div>
        <div className="portal-setup-submit">
          <TactileButton3D
            type="submit"
            loading={setupBusy}
            disabled={setupBusy}
          >
            {setupBusy ? t('login.setupSubmitting') : t('login.setupSubmit')}
          </TactileButton3D>
        </div>
      </form>

      <div className="portal-setup-alt-footer pt-3 border-t border-[var(--border-hair)]">
        <button
          type="button"
          onClick={() => onSwitchToSignIn()}
          className="min-h-[40px] px-2 text-xs font-semibold text-[var(--brand)] hover:underline cursor-pointer whitespace-nowrap"
        >
          {t('login.setupAlreadyLink')} →
        </button>
      </div>
    </section>
  );
};
