import React, { useState } from 'react';
import { Download, Smartphone, X } from 'lucide-react';
import { usePWAInstall } from '@web/lib/usePWAInstall.ts';

export const PWAInstallButton: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  if (isInstallable) {
    return (
      <button
        type="button"
        data-testid="pwa-install-btn"
        onClick={() => void install()}
        title="Install HarbourOS on this device for offline dockside use"
        className="h-8 px-3 rounded-[var(--radius-pill)] bg-[var(--brand)] text-[var(--brand-fg)] hover:bg-[var(--brand-hover)] inline-flex items-center justify-center gap-1.5 text-xs font-semibold cursor-pointer shrink-0 transition-colors"
      >
        <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span className="hidden md:inline">Install App</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          data-testid="pwa-ios-install-btn"
          onClick={() => setShowIOSGuide(true)}
          title="Install HarbourOS on iPhone or iPad"
          className="h-8 px-3 rounded-[var(--radius-pill)] bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--border-hair)] hover:border-[var(--border-strong)] inline-flex items-center justify-center gap-1.5 text-xs font-semibold cursor-pointer shrink-0 transition-colors"
        >
          <Smartphone className="w-3.5 h-3.5 shrink-0 text-[var(--brand)]" aria-hidden="true" />
          <span className="hidden md:inline">Install on iOS</span>
        </button>

        {showIOSGuide && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Install HarbourOS on iOS"
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          >
            <div className="w-full max-w-sm rounded-[var(--radius-card)] bg-[var(--bg-surface)] border border-[var(--border-hair)] p-5 shadow-xl flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-base font-bold text-[var(--text-primary)]">
                  Install HarbourOS on iPad / iPhone
                </h3>
                <button
                  type="button"
                  aria-label="Close iOS install guide"
                  onClick={() => setShowIOSGuide(false)}
                  className="p-1 rounded-[var(--radius-control)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <ol className="text-xs text-[var(--text-secondary)] space-y-2 list-decimal list-inside leading-relaxed">
                <li>
                  Tap the <strong className="text-[var(--text-primary)]">Share</strong> button in
                  Safari&apos;s toolbar.
                </li>
                <li>
                  Scroll down and tap{' '}
                  <strong className="text-[var(--text-primary)]">Add to Home Screen</strong>.
                </li>
                <li>
                  Launch HarbourOS full-screen on dockside pads with offline queue persistence.
                </li>
              </ol>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="mt-1 h-9 w-full rounded-[var(--radius-control)] bg-[var(--brand)] text-[var(--brand-fg)] hover:bg-[var(--brand-hover)] text-xs font-semibold cursor-pointer transition-colors"
              >
                Got it
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};
