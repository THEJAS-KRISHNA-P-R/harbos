import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  BookOpen,
  Languages,
  Plus,
  Radio,
  Search,
  Wifi,
  WifiOff,
} from 'lucide-react';
import {
  AppShell,
  DocksideShell,
  Button,
  Modal,
  Toast,
  EmptyState,
  ErrorBoundary,
  WorkspaceSkeleton,
  DockScaleIcon,
  AuctionGavelBellIcon,
  BuyerCrateEscrowIcon,
  FisherVesselPassbookIcon,
  ThermometerFishGradeIcon,
  HarbourLedgerVaultIcon,
  StatutorySealIcon,
  type NavItem,
} from '@web/ui/index.tsx';
import {
  apiRequest,
  formatOperatorInitials,
  getInMemoryAccessToken,
  getRoleDisplayMeta,
  isAuthRejectionError,
  resolveGlobalKeyboardShortcut,
  setInMemoryAccessToken,
  type BootstrapData,
  type CommandPaletteItem,
  type OperatorProfileResponse,
  type OperatorRow,
  type SessionUser,
} from '@web/lib/api.ts';
import type {
  CommandPaletteFilterScope,
  WorkspaceGroup,
} from '@web/lib/command-palette.ts';
import {
  buildWorkspaceBreadcrumbs,
  resolveNetworkStatusPresentation,
} from '@web/lib/workspace-context.ts';
import {
  buildWorkspaceExportDataset,
  serializeDatasetToCsv,
  serializeDatasetToPdfBytes,
  triggerBrowserFileDownload,
  type WorkspaceExportFormat,
} from '@web/lib/workspace-export.ts';
import {
  classifyReplayErrorStatus,
  enqueueOfflineAction,
  readOfflineQueue,
  replayOfflineQueue,
  type QueuedOfflineAction,
  type SubmitWeighingPayload,
} from '@web/lib/offline-queue.ts';
import {
  createPersistentOfflineQueueAdapter,
  mergeOfflineActionLists,
  type OfflineQueuePersistenceAdapter,
} from '@web/lib/offline-queue-idb.ts';
import {
  computeMasterdataStaleness,
  createMasterdataCacheAdapter,
  extractCachedMasterdataCounts,
  type MasterdataCacheAdapter,
} from '@web/lib/masterdata-cache-idb.ts';
import {
  clearStoredSession,
  extractWorkspaceFromPathname,
  getBrowserLocalStorage,
  isWorkspaceAuthorizedForRole,
  persistStoredJwt,
  persistStoredWorkspace,
  readStoredJwt,
  readStoredWorkspace,
  resolveRehydratedWorkspace,
} from '@web/lib/session-storage.ts';
import { WORKSPACES, type Role, type WorkspaceId } from '@shared/contracts/rbac.ts';
import {
  LedgerInspectorDrawer,
  type GoldenVectorRow,
} from '@web/app/components/LedgerInspectorDrawer.tsx';
import { OperatorProfileDrawer } from '@web/app/components/OperatorProfileDrawer.tsx';
import { LoginPortalScreen } from '@web/app/components/LoginPortalScreen.tsx';
import { CommandPaletteModal } from '@web/app/components/CommandPaletteModal.tsx';
import { TenantOnboardingWizard } from '@web/app/components/TenantOnboardingWizard.tsx';
import { WorkspaceBreadcrumbs } from '@web/app/components/WorkspaceBreadcrumbs.tsx';
import { WorkspaceExportMenu } from '@web/app/components/WorkspaceExportMenu.tsx';
import { PWAInstallButton } from '@web/app/components/PWAInstallButton.tsx';
import {
  useHarbourRealtime,
  type RealtimeHarbourEvent,
} from '@web/lib/useHarbourRealtime.ts';
import { useI18n } from '@web/i18n/index.tsx';

const WeighingWorkspace = React.lazy(async () => {
  const m = await import('@web/workspaces/weighing/index.tsx');
  return { default: m.WeighingWorkspace };
});
const PitWorkspace = React.lazy(async () => {
  const m = await import('@web/workspaces/pit/index.tsx');
  return { default: m.PitWorkspace };
});
const BuyerWorkspace = React.lazy(async () => {
  const m = await import('@web/workspaces/buyer/index.tsx');
  return { default: m.BuyerWorkspace };
});
const FisherWorkspace = React.lazy(async () => {
  const m = await import('@web/workspaces/fisher/index.tsx');
  return { default: m.FisherWorkspace };
});
const InspectorWorkspace = React.lazy(async () => {
  const m = await import('@web/workspaces/inspector/index.tsx');
  return { default: m.InspectorWorkspace };
});
const HarbourWorkspace = React.lazy(async () => {
  const m = await import('@web/workspaces/harbour/index.tsx');
  return { default: m.HarbourWorkspace };
});
const PlatformWorkspace = React.lazy(async () => {
  const m = await import('@web/workspaces/platform/index.tsx');
  return { default: m.PlatformWorkspace };
});
const DevDesignSystemGalleryScreen = import.meta.env.DEV
  ? React.lazy(async () => {
      const m = await import('@web/app/components/DesignSystemGalleryScreen.tsx');
      return { default: m.DesignSystemGalleryScreen };
    })
  : null;

const WORKSPACE_ICONS: Record<WorkspaceId, React.ReactNode> = {
  weighing: <DockScaleIcon size={18} />,
  pit: <AuctionGavelBellIcon size={18} />,
  buyer: <BuyerCrateEscrowIcon size={18} />,
  fisher: <FisherVesselPassbookIcon size={18} />,
  inspector: <ThermometerFishGradeIcon size={18} />,
  harbour: <HarbourLedgerVaultIcon size={18} />,
  platform: <StatutorySealIcon size={18} />,
};

const WORKSPACE_GROUPS: Record<WorkspaceId, 'operations' | 'clearing' | 'governance'> = {
  weighing: 'operations',
  inspector: 'operations',
  pit: 'operations',
  buyer: 'clearing',
  fisher: 'clearing',
  harbour: 'governance',
  platform: 'governance',
};

const ROLE_DEFAULT_WORKSPACE: Record<Role, WorkspaceId> = {
  WEIGHING_OPERATOR: 'weighing',
  LICENSED_AUCTIONEER: 'pit',
  WHOLESALE_BUYER: 'buyer',
  FISHERMAN_BOAT_OWNER: 'fisher',
  AUTHORIZED_INSPECTOR: 'inspector',
  HARBOUR_ADMIN: 'harbour',
  ACCOUNTANT: 'harbour',
  SUPER_ADMIN: 'platform',
};

const DEV_DEEP_LINK_ROLE: Record<WorkspaceId, Role> = {
  weighing: 'WEIGHING_OPERATOR',
  pit: 'LICENSED_AUCTIONEER',
  buyer: 'WHOLESALE_BUYER',
  fisher: 'FISHERMAN_BOAT_OWNER',
  inspector: 'AUTHORIZED_INSPECTOR',
  harbour: 'HARBOUR_ADMIN',
  platform: 'SUPER_ADMIN',
};

const LEDGER_ALLOWED_ROLES: ReadonlySet<Role> = new Set([
  'SUPER_ADMIN',
  'HARBOUR_ADMIN',
  'ACCOUNTANT',
]);

const GOLDEN_VECTOR_ROWS: ReadonlyArray<GoldenVectorRow> = [
  {
    mode: 'A: FIXED_SAAS_ONLY',
    fisherman: '₹95,000.00 (9,500,000 p)',
    bonus: '₹2,000.00 (200,000 p)',
    auctioneer: '₹1,000.00 (100,000 p)',
    hms: '₹1,000.00 (100,000 p)',
    coop: '₹1,000.00 (100,000 p)',
    hos: '₹0.00 (0 p)',
    payable: '₹1,00,000.00 (10,000,000 p)',
  },
  {
    mode: 'B: INSTITUTIONAL_TECH_SHARE',
    fisherman: '₹95,000.00 (9,500,000 p)',
    bonus: '₹2,000.00 (200,000 p)',
    auctioneer: '₹1,000.00 (100,000 p)',
    hms: '₹800.00 (80,000 p)',
    coop: '₹800.00 (80,000 p)',
    hos: '₹400.00 (40,000 p)',
    payable: '₹1,00,000.00 (10,000,000 p)',
  },
  {
    mode: 'C: HYBRID (B + 100 bps + GST)',
    fisherman: '₹95,000.00 (9,500,000 p)',
    bonus: '₹2,000.00 (200,000 p)',
    auctioneer: '₹1,000.00 (100,000 p)',
    hms: '₹800.00 (80,000 p)',
    coop: '₹800.00 (80,000 p)',
    hos: '₹1,400.00 + ₹180 GST',
    payable: '₹1,01,180.00 (10,118,000 p)',
  },
];

export const App: React.FC = () => {
  const { locale, setLocale, t } = useI18n();
  const lang = locale;
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [bootstrap, setBootstrap] = useState<BootstrapData | null>(null);
  const [bootstrapRefreshing, setBootstrapRefreshing] = useState(false);
  const [personaSwitching, setPersonaSwitching] = useState(false);
  const [tenantSwitching, setTenantSwitching] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const activeTenantIdRef = useRef<string | undefined>(undefined);
  activeTenantIdRef.current = user?.tenantId;
  const didMountBootstrapRef = useRef(false);
  const [activeWorkspace, setActiveWorkspace] = useState<WorkspaceId>(() => {
    if (typeof window !== 'undefined') {
      const pathWs = extractWorkspaceFromPathname(window.location.pathname);
      if (pathWs) return pathWs;
      const storedWs = readStoredWorkspace(getBrowserLocalStorage());
      if (storedWs) return storedWs;
    }
    return 'harbour';
  });
  const [screenMode, setScreenMode] = useState<'workspace' | 'login' | 'gallery'>(() => {
    if (typeof window !== 'undefined' && window.location.pathname === '/ui') return 'gallery';
    if (typeof window !== 'undefined' && window.location.pathname === '/login') return 'login';
    return 'workspace';
  });
  const [docksideMobileLayout, setDocksideMobileLayout] = useState(false);

  // OTP Login states
  const [phoneInput, setPhoneInput] = useState('');
  const [otpInput, setOtpInput] = useState('');
  const [devEchoOtp, setDevEchoOtp] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSuccess, setAuthSuccess] = useState<string | null>(null);

  // Drawers & Modals: Ledger Inspector, Operator Profile, Command Palette (⌘K)
  const [ledgerDrawerOpen, setLedgerDrawerOpen] = useState(false);
  const [autoOpenUtrSignal, setAutoOpenUtrSignal] = useState(0);
  const [profileDrawerOpen, setProfileDrawerOpen] = useState(false);
  const [profileTab, setProfileTab] = useState<'identity' | 'switch' | 'session'>('identity');
  const [profileData, setProfileData] = useState<OperatorProfileResponse | null>(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [editFullName, setEditFullName] = useState('');
  const [editPhoneE164, setEditPhoneE164] = useState('');
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileFeedback, setProfileFeedback] = useState<{
    tone: 'ok' | 'warn' | 'danger' | 'info';
    title: string;
    msg: string;
  } | null>(null);
  const [galleryModalOpen, setGalleryModalOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [commandPaletteInitialScope, setCommandPaletteInitialScope] =
    useState<CommandPaletteFilterScope>('all');

  // Real-time browser network status monitoring + IndexedDB-backed offline action queue
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [recentlyReconnected, setRecentlyReconnected] = useState(false);
  const [dismissedOfflineToast, setDismissedOfflineToast] = useState(false);
  const [queue, setQueue] = useState<ReadonlyArray<QueuedOfflineAction>>(() =>
    readOfflineQueue(getBrowserLocalStorage())
  );
  const [queueHydrated, setQueueHydrated] = useState(false);
  const [replayingQueue, setReplayingQueue] = useState(false);
  const [queueSyncFeedback, setQueueSyncFeedback] = useState<{
    tone: 'ok' | 'warn' | 'danger' | 'info';
    title: string;
    message: string;
  } | null>(null);
  const [exportFeedback, setExportFeedback] = useState<{
    title: string;
    message: string;
  } | null>(null);
  const exportToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queueSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tokenRef = useRef<string | null>(null);
  tokenRef.current = token;
  const queueRef = useRef<ReadonlyArray<QueuedOfflineAction>>(queue);
  queueRef.current = queue;
  const offlineQueueAdapterRef = useRef<OfflineQueuePersistenceAdapter | null>(null);
  const getOfflineQueueAdapter = useCallback((): OfflineQueuePersistenceAdapter => {
    if (!offlineQueueAdapterRef.current) {
      offlineQueueAdapterRef.current = createPersistentOfflineQueueAdapter({
        legacyStorage: getBrowserLocalStorage(),
      });
    }
    return offlineQueueAdapterRef.current;
  }, []);
  const masterdataCacheRef = useRef<MasterdataCacheAdapter | null>(null);
  const getMasterdataCacheAdapter = useCallback((): MasterdataCacheAdapter => {
    if (!masterdataCacheRef.current) {
      masterdataCacheRef.current = createMasterdataCacheAdapter();
    }
    return masterdataCacheRef.current;
  }, []);
  const [snapshotMeta, setSnapshotMeta] = useState<{
    versionStamp: string | null;
    cachedAtIso: string | null;
    fromCache: boolean;
  }>({ versionStamp: null, cachedAtIso: null, fromCache: false });
  const [stalenessClockMs, setStalenessClockMs] = useState<number>(() => Date.now());
  const replayingRef = useRef(false);
  const wasOfflineRef = useRef<boolean>(!isOnline);

  // Hydrate offline queue from IndexedDB on mount (migrating any legacy localStorage items)
  useEffect(() => {
    let active = true;
    const adapter = getOfflineQueueAdapter();
    void adapter
      .loadAndMigrate()
      .then(({ actions }) => {
        if (!active) return;
        setQueue((prev) => {
          const merged = mergeOfflineActionLists(actions, prev);
          queueRef.current = merged;
          // If any action was enqueued while IndexedDB was still opening, persist the merged set
          if (merged.length > actions.length) {
            void adapter.replaceAll(merged);
          }
          return merged;
        });
      })
      .finally(() => {
        if (active) {
          setQueueHydrated(true);
        }
      });

    return () => {
      active = false;
      adapter.close();
      offlineQueueAdapterRef.current = null;
    };
  }, [getOfflineQueueAdapter]);

  useEffect(() => {
    return () => {
      if (exportToastTimerRef.current) {
        clearTimeout(exportToastTimerRef.current);
      }
      if (queueSyncTimerRef.current) {
        clearTimeout(queueSyncTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const id = setInterval(() => setStalenessClockMs(Date.now()), 60_000);
    return () => {
      clearInterval(id);
      masterdataCacheRef.current?.close();
      masterdataCacheRef.current = null;
    };
  }, []);

  // Persist role-scoped masterdata snapshot (vessels, species, buyers, open lots) to IndexedDB on every fresh fetch
  useEffect(() => {
    if (!bootstrap || !user || snapshotMeta.fromCache) return;
    const versionStamp = bootstrap.masterdataVersion ?? snapshotMeta.versionStamp ?? undefined;
    const cachedAtIso = bootstrap.snapshotGeneratedAt ?? snapshotMeta.cachedAtIso ?? new Date().toISOString();
    void getMasterdataCacheAdapter().saveSnapshot({
      user,
      snapshot: bootstrap,
      versionStamp,
      cachedAtIso,
    });
  }, [bootstrap, user, snapshotMeta.fromCache, snapshotMeta.versionStamp, snapshotMeta.cachedAtIso, getMasterdataCacheAdapter]);

  const loadBootstrap = useCallback(async (jwt: string): Promise<void> => {
    setBootstrapRefreshing(true);
    try {
      const data = await apiRequest<BootstrapData>('/api/v1/bootstrap', {
        method: 'GET',
        token: jwt,
      });
      setBootstrap(data);
      setSnapshotMeta({
        versionStamp: data.masterdataVersion ?? null,
        cachedAtIso: data.snapshotGeneratedAt ?? new Date().toISOString(),
        fromCache: false,
      });
    } finally {
      setBootstrapRefreshing(false);
    }
  }, []);

  const enqueueAction = useCallback(
    (action: QueuedOfflineAction): void => {
      const adapter = getOfflineQueueAdapter();
      setQueue((prev) => {
        const next = enqueueOfflineAction(prev, action);
        if (next !== prev) {
          queueRef.current = next;
          void adapter.putAction(action);
        }
        return next;
      });
    },
    [getOfflineQueueAdapter]
  );

  const replayPendingQueue = useCallback(
    async (activeToken: string, targetTenantId: string): Promise<void> => {
      if (replayingRef.current) return;
      const snapshot = queueRef.current;
      const pendingForTenant = snapshot.filter((item) => item.tenantId === targetTenantId);
      if (pendingForTenant.length === 0) return;

      replayingRef.current = true;
      setReplayingQueue(true);
      try {
        const summary = await replayOfflineQueue({
          queue: snapshot,
          tenantId: targetTenantId,
          executeAction: async (action) => {
            try {
              if (action.type === 'submit-weighing') {
                await apiRequest<{ syncedCount: number }>('/api/v1/sync/commands', {
                  method: 'POST',
                  token: activeToken,
                  body: { commands: [action.payload] },
                });
                return { status: 'ok' };
              }
              await apiRequest<{ compensatingJournalId: string }>('/api/v1/ledger/reversals', {
                method: 'POST',
                token: activeToken,
                body: { action: 'APPROVE', reversalId: action.payload.reversalId },
              });
              return { status: 'ok' };
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'Offline replay error';
              return { status: classifyReplayErrorStatus(msg), errorMessage: msg };
            }
          },
        });

        const resolvedIds = [
          ...summary.replayedActions.map((a) => a.id),
          ...summary.droppedActions.map((d) => d.action.id),
        ];
        if (resolvedIds.length > 0) {
          const resolvedSet = new Set(resolvedIds);
          setQueue((prev) => {
            const next = prev.filter((item) => !resolvedSet.has(item.id));
            queueRef.current = next;
            return next;
          });
          await getOfflineQueueAdapter().deleteByIds(resolvedIds);
        }

        if (summary.replayedActions.length > 0 || summary.droppedActions.length > 0) {
          try {
            await loadBootstrap(activeToken);
          } catch {
            setBootstrapRefreshing(false);
          }
        }

        if (queueSyncTimerRef.current) {
          clearTimeout(queueSyncTimerRef.current);
        }

        if (summary.droppedActions.length > 0 && summary.replayedActions.length === 0) {
          const firstErr = summary.droppedActions[0]!.errorMessage;
          setQueueSyncFeedback({
            tone: 'warn',
            title: `Queued action rejected (${summary.droppedActions.length})`,
            message: `${summary.droppedActions[0]!.action.label}: ${firstErr}`,
          });
        } else if (summary.replayedActions.length > 0) {
          const n = summary.replayedActions.length;
          const droppedNote =
            summary.droppedActions.length > 0
              ? ` ${summary.droppedActions.length} rejected by policy.`
              : '';
          const retriedNote =
            summary.retriedActions.length > 0
              ? ` ${summary.retriedActions.length} still pending retry.`
              : '';
          setQueueSyncFeedback({
            tone: summary.droppedActions.length > 0 || summary.retriedActions.length > 0 ? 'warn' : 'ok',
            title: `Replayed ${n} queued offline ${n === 1 ? 'action' : 'actions'}`,
            message: `Synchronized ${summary.replayedActions.map((a) => a.type).join(', ')} with the harbour ledger.${droppedNote}${retriedNote}`,
          });
        } else if (summary.retriedActions.length > 0) {
          setQueueSyncFeedback({
            tone: 'warn',
            title: 'Offline queue replay deferred',
            message: `${summary.retriedActions.length} queued ${
              summary.retriedActions.length === 1 ? 'action remains' : 'actions remain'
            } saved locally until the server is reachable.`,
          });
        }

        queueSyncTimerRef.current = setTimeout(() => {
          setQueueSyncFeedback(null);
          queueSyncTimerRef.current = null;
        }, 6000);
      } finally {
        replayingRef.current = false;
        setReplayingQueue(false);
      }
    },
    [loadBootstrap, getOfflineQueueAdapter]
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const handleOffline = (): void => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      setIsOnline(false);
      setRecentlyReconnected(false);
      setDismissedOfflineToast(false);
    };

    const handleOnline = (): void => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
      }
      setIsOnline(true);
      setRecentlyReconnected(true);
      setDismissedOfflineToast(false);
      if (tokenRef.current) {
        void loadBootstrap(tokenRef.current).catch(() => {
          setBootstrapRefreshing(false);
        });
      }
      reconnectTimer = setTimeout(() => {
        setRecentlyReconnected(false);
        reconnectTimer = null;
      }, 5000);
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [loadBootstrap]);

  // Automatically replay persisted offline actions when isOnline transitions false -> true
  const activeTenantId = bootstrap?.tenant?.tenant_id ?? user?.tenantId ?? '';
  useEffect(() => {
    if (!isOnline) {
      wasOfflineRef.current = true;
      return;
    }
    if (queueHydrated && wasOfflineRef.current && token && activeTenantId) {
      wasOfflineRef.current = false;
      if (queueRef.current.some((item) => item.tenantId === activeTenantId)) {
        void replayPendingQueue(token, activeTenantId);
      }
    }
  }, [isOnline, queueHydrated, token, activeTenantId, replayPendingQueue]);

  // Live multi-device SSE synchronization across weighing, QC, pit pads, and harbour office
  const realtimeRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [liveSyncNotice, setLiveSyncNotice] = useState<RealtimeHarbourEvent | null>(null);
  const [realtimeTick, setRealtimeTick] = useState(0);
  const handleRealtimeEvent = useCallback(
    (ev: RealtimeHarbourEvent) => {
      setLiveSyncNotice(ev);
      setRealtimeTick((n) => n + 1);
      if (realtimeRefreshTimerRef.current) {
        clearTimeout(realtimeRefreshTimerRef.current);
      }
      realtimeRefreshTimerRef.current = setTimeout(() => {
        realtimeRefreshTimerRef.current = null;
        if (tokenRef.current) {
          void loadBootstrap(tokenRef.current).catch(() => {
            setBootstrapRefreshing(false);
          });
        }
      }, 350);
    },
    [loadBootstrap]
  );

  useEffect(() => {
    return () => {
      if (realtimeRefreshTimerRef.current) {
        clearTimeout(realtimeRefreshTimerRef.current);
      }
    };
  }, []);

  const { connected: realtimeConnected } = useHarbourRealtime({
    token,
    enabled: Boolean(token && isOnline && screenMode === 'workspace'),
    onEvent: handleRealtimeEvent,
  });

  useEffect(() => {
    if (!liveSyncNotice) return;
    const timer = setTimeout(() => setLiveSyncNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [liveSyncNotice]);

  const loadOperatorProfile = useCallback(async (jwt: string): Promise<void> => {
    setProfileLoading(true);
    try {
      const res = await apiRequest<OperatorProfileResponse>('/api/v1/auth/profile', {
        method: 'GET',
        token: jwt,
      });
      setProfileData(res);
      setEditFullName(res.profile.full_name);
      setEditPhoneE164(res.profile.phone_e164);
    } catch (err: unknown) {
      if (err instanceof Error && err.message.includes('401')) {
        setProfileData(null);
      }
    } finally {
      setProfileLoading(false);
    }
  }, []);

  const commitAccessToken = useCallback((nextToken: string | null): void => {
    setToken(nextToken);
    persistStoredJwt(getBrowserLocalStorage(), nextToken);
    setInMemoryAccessToken(nextToken, (refreshedToken) => {
      setToken(refreshedToken);
      persistStoredJwt(getBrowserLocalStorage(), refreshedToken);
    });
  }, []);

  const commitActiveWorkspace = useCallback((nextWorkspace: WorkspaceId): void => {
    setActiveWorkspace(nextWorkspace);
    persistStoredWorkspace(getBrowserLocalStorage(), nextWorkspace);
  }, []);

  const handlePersonaSwitch = useCallback(
    async (
      role: Role,
      options?: {
        silentFallbackToLogin?: boolean;
        preservePathIfAllowed?: boolean;
        preferredWorkspace?: WorkspaceId | null;
        tenantId?: string;
      }
    ): Promise<void> => {
      setPersonaSwitching(true);
      try {
        const targetTenantId = options?.tenantId ?? activeTenantIdRef.current;
        const res = await apiRequest<{ accessToken: string; user: SessionUser }>(
          '/api/v1/auth/persona-switch',
          {
            method: 'POST',
            body: targetTenantId ? { role, tenantId: targetTenantId } : { role },
          }
        );
        commitAccessToken(res.accessToken);
        setUser(res.user);
        setPhoneInput(res.user.phoneE164);
        setEditFullName(res.user.fullName);
        setEditPhoneE164(res.user.phoneE164);
        if (!LEDGER_ALLOWED_ROLES.has(res.user.role)) {
          setLedgerDrawerOpen(false);
        }
        const pathWs =
          typeof window !== 'undefined'
            ? extractWorkspaceFromPathname(window.location.pathname)
            : null;
        const candidateWs = options?.preservePathIfAllowed
          ? (pathWs ?? options?.preferredWorkspace ?? null)
          : null;
        const targetWorkspace =
          candidateWs && isWorkspaceAuthorizedForRole(candidateWs, res.user.role)
            ? candidateWs
            : (ROLE_DEFAULT_WORKSPACE[res.user.role] ?? 'harbour');
        commitActiveWorkspace(targetWorkspace);
        if (typeof window !== 'undefined' && window.location.pathname !== '/ui') {
          window.history.replaceState({}, '', `/w/${targetWorkspace}`);
        }
        setScreenMode((prev) => (prev === 'gallery' ? 'gallery' : 'workspace'));
        await Promise.all([
          loadBootstrap(res.accessToken),
          loadOperatorProfile(res.accessToken),
        ]);
      } catch (err) {
        if (options?.silentFallbackToLogin) {
          setScreenMode((prev) => (prev === 'gallery' ? 'gallery' : 'login'));
          return;
        }
        setAuthError(err instanceof Error ? err.message : 'Failed to switch persona');
      } finally {
        setPersonaSwitching(false);
      }
    },
    [commitAccessToken, commitActiveWorkspace, loadBootstrap, loadOperatorProfile]
  );

  const handleSwitchTenant = useCallback(
    async (tenantId: string, targetWorkspace?: WorkspaceId): Promise<void> => {
      if (!tenantId) return;
      setTenantSwitching(true);
      try {
        let nextToken: string;
        let nextUser: SessionUser;
        if (user?.role === 'SUPER_ADMIN' && token) {
          const res = await apiRequest<{ accessToken: string; user: SessionUser }>(
            '/api/v1/auth/tenant-switch',
            {
              method: 'POST',
              token,
              body: { tenantId },
            }
          );
          nextToken = res.accessToken;
          nextUser = res.user;
        } else {
          const res = await apiRequest<{ accessToken: string; user: SessionUser }>(
            '/api/v1/auth/persona-switch',
            {
              method: 'POST',
              body: { role: user?.role ?? 'SUPER_ADMIN', tenantId },
            }
          );
          nextToken = res.accessToken;
          nextUser = res.user;
        }
        commitAccessToken(nextToken);
        setUser(nextUser);
        setPhoneInput(nextUser.phoneE164);
        setEditFullName(nextUser.fullName);
        setEditPhoneE164(nextUser.phoneE164);
        if (targetWorkspace) {
          commitActiveWorkspace(targetWorkspace);
          if (typeof window !== 'undefined' && window.location.pathname !== '/ui') {
            window.history.replaceState({}, '', `/w/${targetWorkspace}`);
          }
        }
        setScreenMode((prev) => (prev === 'gallery' ? 'gallery' : 'workspace'));
        await Promise.all([
          loadBootstrap(nextToken),
          loadOperatorProfile(nextToken),
        ]);
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : 'Failed to switch tenant');
      } finally {
        setTenantSwitching(false);
      }
    },
    [
      user?.role,
      token,
      commitAccessToken,
      commitActiveWorkspace,
      loadBootstrap,
      loadOperatorProfile,
    ]
  );

  const handleOnboardingComplete = useCallback(
    async (result: {
      accessToken: string;
      user: SessionUser;
      tenantId: string;
      tenantName: string;
      targetWorkspace: WorkspaceId;
    }): Promise<void> => {
      setOnboardingOpen(false);
      commitAccessToken(result.accessToken);
      setUser(result.user);
      setPhoneInput(result.user.phoneE164);
      setEditFullName(result.user.fullName);
      setEditPhoneE164(result.user.phoneE164);
      commitActiveWorkspace(result.targetWorkspace);
      setScreenMode('workspace');
      if (typeof window !== 'undefined') {
        window.history.replaceState({}, '', `/w/${result.targetWorkspace}`);
      }
      await Promise.all([
        loadBootstrap(result.accessToken),
        loadOperatorProfile(result.accessToken),
      ]);
    },
    [commitAccessToken, commitActiveWorkspace, loadBootstrap, loadOperatorProfile]
  );

  useEffect(() => {
    if (didMountBootstrapRef.current) return;
    didMountBootstrapRef.current = true;

    const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
    if (pathname === '/login') {
      setScreenMode('login');
      return;
    }

    const storage = getBrowserLocalStorage();
    const storedJwt = readStoredJwt(storage);
    const storedWorkspace = readStoredWorkspace(storage);
    const pathWorkspace = extractWorkspaceFromPathname(pathname);

    const runInitialBootstrap = async (): Promise<void> => {
      if (storedJwt) {
        setBootstrapRefreshing(true);
        try {
          setInMemoryAccessToken(storedJwt, (refreshedToken) => {
            setToken(refreshedToken);
            persistStoredJwt(storage, refreshedToken);
          });
          const [profileRes, bootstrapRes] = await Promise.all([
            apiRequest<OperatorProfileResponse>('/api/v1/auth/profile', {
              method: 'GET',
              token: storedJwt,
            }),
            apiRequest<BootstrapData>('/api/v1/bootstrap', {
              method: 'GET',
              token: storedJwt,
            }),
          ]);

          const restoredUser: SessionUser = {
            userId: profileRes.profile.user_id,
            tenantId: bootstrapRes.tenant?.tenant_id ?? profileRes.profile.tenant_id,
            phoneE164: profileRes.profile.phone_e164,
            fullName: profileRes.profile.full_name,
            role: profileRes.profile.role,
            entityRefId: profileRes.profile.entity_ref_id,
            lastKnownLocation: profileRes.lastKnownLocation ?? null,
          };

          const shouldUseDevDeepLinkInstead =
            !import.meta.env.PROD &&
            Boolean(pathWorkspace) &&
            !isWorkspaceAuthorizedForRole(pathWorkspace!, restoredUser.role);

          if (!shouldUseDevDeepLinkInstead) {
            const effectiveJwt = getInMemoryAccessToken() ?? storedJwt;
            const targetWorkspace = resolveRehydratedWorkspace({
              pathname,
              storedWorkspace,
              role: restoredUser.role,
              roleDefaultWorkspace: ROLE_DEFAULT_WORKSPACE[restoredUser.role] ?? 'harbour',
            });
            commitAccessToken(effectiveJwt);
            setUser(restoredUser);
            setPhoneInput(restoredUser.phoneE164);
            setEditFullName(restoredUser.fullName);
            setEditPhoneE164(restoredUser.phoneE164);
            setProfileData(profileRes);
            setBootstrap(bootstrapRes);
            setSnapshotMeta({
              versionStamp: bootstrapRes.masterdataVersion ?? null,
              cachedAtIso: bootstrapRes.snapshotGeneratedAt ?? new Date().toISOString(),
              fromCache: false,
            });
            commitActiveWorkspace(targetWorkspace);
            if (!LEDGER_ALLOWED_ROLES.has(restoredUser.role)) {
              setLedgerDrawerOpen(false);
            }
            if (typeof window !== 'undefined' && pathname !== '/ui') {
              window.history.replaceState({}, '', `/w/${targetWorkspace}`);
            }
            setScreenMode((prev) => (prev === 'gallery' ? 'gallery' : 'workspace'));
            return;
          }
        } catch (err) {
          if (!isAuthRejectionError(err)) {
            const cached = await getMasterdataCacheAdapter().loadLatestSnapshot();
            if (cached) {
              const targetWorkspace = resolveRehydratedWorkspace({
                pathname,
                storedWorkspace,
                role: cached.user.role,
                roleDefaultWorkspace: ROLE_DEFAULT_WORKSPACE[cached.user.role] ?? 'harbour',
              });
              commitAccessToken(storedJwt);
              setUser(cached.user);
              setPhoneInput(cached.user.phoneE164);
              setEditFullName(cached.user.fullName);
              setEditPhoneE164(cached.user.phoneE164);
              setBootstrap(cached.snapshot);
              setSnapshotMeta({
                versionStamp: cached.versionStamp,
                cachedAtIso: cached.cachedAtIso,
                fromCache: true,
              });
              commitActiveWorkspace(targetWorkspace);
              if (!LEDGER_ALLOWED_ROLES.has(cached.user.role)) {
                setLedgerDrawerOpen(false);
              }
              setScreenMode((prev) => (prev === 'gallery' ? 'gallery' : 'workspace'));
              return;
            }
          }
          clearStoredSession(storage, { clearWorkspace: false });
          setInMemoryAccessToken(null);
        } finally {
          setBootstrapRefreshing(false);
        }
      }

      if (!import.meta.env.PROD) {
        const preferredWs = pathWorkspace ?? storedWorkspace;
        const initialRole: Role =
          preferredWs && preferredWs in DEV_DEEP_LINK_ROLE
            ? DEV_DEEP_LINK_ROLE[preferredWs]
            : 'HARBOUR_ADMIN';
        await handlePersonaSwitch(initialRole, {
          silentFallbackToLogin: true,
          preservePathIfAllowed: true,
          preferredWorkspace: preferredWs,
        });
      } else {
        setScreenMode('login');
      }
    };

    void runInitialBootstrap();
  }, [commitAccessToken, commitActiveWorkspace, getMasterdataCacheAdapter, handlePersonaSwitch]);

  const allowedWorkspaces = useMemo(
    () => (user ? WORKSPACES.filter((w) => w.allowedRoles.includes(user.role)) : []),
    [user]
  );
  const allowedWorkspaceIds = useMemo(
    () => new Set<WorkspaceId>(allowedWorkspaces.map((w) => w.id)),
    [allowedWorkspaces]
  );
  const canAccessLedger = Boolean(user && LEDGER_ALLOWED_ROLES.has(user.role));
  const isActiveWorkspaceAuthorized = Boolean(
    user && allowedWorkspaceIds.has(activeWorkspace)
  );

  // Global keyboard shortcuts: ⌘K (Command Palette), L (Ledger Drawer), / or F (Focus Audit Filter), 1-7 (Switch Workspace)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase() ?? '';
      const isEditableTarget =
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        Boolean(target?.isContentEditable);

      const intent = resolveGlobalKeyboardShortcut({
        key: e.key,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        isEditableTarget,
        ledgerDrawerOpen,
      });

      if (intent.type === 'TOGGLE_COMMAND_PALETTE') {
        e.preventDefault();
        setCommandPaletteInitialScope('all');
        setCommandPaletteOpen((prev) => !prev);
      } else if (intent.type === 'TOGGLE_LEDGER_DRAWER' && canAccessLedger) {
        e.preventDefault();
        setLedgerDrawerOpen((prev) => !prev);
      } else if (intent.type === 'FOCUS_AUDIT_FILTER') {
        e.preventDefault();
        const filterEl = document.querySelector<HTMLInputElement>(
          '[aria-label="Filter audit logs by action_code or target_id"]'
        );
        filterEl?.focus();
      } else if (
        intent.type === 'SWITCH_WORKSPACE' &&
        !ledgerDrawerOpen &&
        !commandPaletteOpen &&
        !profileDrawerOpen
      ) {
        const ws = allowedWorkspaces[intent.workspaceIndex];
        if (ws) {
          e.preventDefault();
          commitActiveWorkspace(ws.id);
          setScreenMode('workspace');
          if (typeof window !== 'undefined') {
            window.history.replaceState({}, '', `/w/${ws.id}`);
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    ledgerDrawerOpen,
    commandPaletteOpen,
    profileDrawerOpen,
    allowedWorkspaces,
    canAccessLedger,
    commitActiveWorkspace,
  ]);

  const handleRequestOtp = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setAuthError(null);
    setAuthSuccess(null);
    try {
      const res = await apiRequest<{
        status: string;
        message: string;
        devOtpEcho?: string;
      }>('/api/v1/auth/otp/request', {
        method: 'POST',
        body: { phoneE164: phoneInput },
      });
      if (res.devOtpEcho) {
        setDevEchoOtp(res.devOtpEcho);
        setOtpInput(res.devOtpEcho);
      }
      setAuthSuccess(res.message || 'If this phone number is registered, a 6-digit OTP has been dispatched.');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'OTP request failed');
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setAuthError(null);
    try {
      const res = await apiRequest<{ accessToken: string; user: SessionUser }>(
        '/api/v1/auth/otp/verify',
        {
          method: 'POST',
          body: { phoneE164: phoneInput, otpCode: otpInput },
        }
      );
      commitAccessToken(res.accessToken);
      setUser(res.user);
      setEditFullName(res.user.fullName);
      setEditPhoneE164(res.user.phoneE164);
      const nextWs = resolveRehydratedWorkspace({
        pathname: typeof window !== 'undefined' ? window.location.pathname : '/',
        storedWorkspace: readStoredWorkspace(getBrowserLocalStorage()),
        role: res.user.role,
        roleDefaultWorkspace: ROLE_DEFAULT_WORKSPACE[res.user.role],
      });
      commitActiveWorkspace(nextWs);
      if (typeof window !== 'undefined') {
        window.history.replaceState({}, '', `/w/${nextWs}`);
      }
      setScreenMode('workspace');
      await Promise.all([
        loadBootstrap(res.accessToken),
        loadOperatorProfile(res.accessToken),
      ]);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'OTP verification failed');
    }
  };

  const handleSaveProfile = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!token) return;
    setProfileSaving(true);
    setProfileFeedback(null);
    try {
      const res = await apiRequest<{ accessToken: string; user: SessionUser }>(
        '/api/v1/auth/profile',
        {
          method: 'POST',
          token,
          body: {
            fullName: editFullName,
            phoneE164: editPhoneE164,
          },
        }
      );
      commitAccessToken(res.accessToken);
      setUser(res.user);
      await Promise.all([
        loadBootstrap(res.accessToken),
        loadOperatorProfile(res.accessToken),
      ]);
      setProfileFeedback({
        tone: 'ok',
        title: 'Profile saved',
        msg: `Updated details for ${res.user.fullName} (${res.user.phoneE164}).`,
      });
    } catch (err) {
      setProfileFeedback({
        tone: 'danger',
        title: 'Profile Update Failed',
        msg: err instanceof Error ? err.message : 'Error updating profile',
      });
    } finally {
      setProfileSaving(false);
    }
  };

  const activeRoleMeta = getRoleDisplayMeta(user?.role ?? 'HARBOUR_ADMIN');
  const activeInitials = formatOperatorInitials(user?.fullName ?? 'Capt. Mathew Thomas');

  const getWorkspaceBadge = (wsId: WorkspaceId): string | undefined => {
    if (!bootstrap) return undefined;
    const lots = Array.isArray(bootstrap.lots) ? bootstrap.lots : [];
    const reversals = Array.isArray(bootstrap.reversals) ? bootstrap.reversals : [];
    if (wsId === 'weighing') return lots.length > 0 ? String(lots.length) : undefined;
    if (wsId === 'pit') {
      const openCount = lots.filter((l) => l.available_boxes > 0).length;
      return openCount > 0 ? String(openCount) : undefined;
    }
    if (wsId === 'harbour') {
      const pendingRev = reversals.filter(
        (r) => r.status === 'PENDING_SECOND_APPROVAL'
      ).length;
      return pendingRev > 0 ? String(pendingRev) : undefined;
    }
    return undefined;
  };

  const SHORT_NAV_LABELS: Record<WorkspaceId, { en: string; ml: string }> = {
    weighing: { en: 'Weighing', ml: 'തൂക്കം' },
    pit: { en: 'Pit Pad', ml: 'ലേലം' },
    inspector: { en: 'Quality', ml: 'ഗുണനിലവാരം' },
    buyer: { en: 'Buyer', ml: 'വാങ്ങൽ' },
    fisher: { en: 'Passbook', ml: 'പാസ്ബുക്ക്' },
    harbour: { en: 'Harbour', ml: 'ഹാർബർ' },
    platform: { en: 'Platform', ml: 'പ്ലാറ്റ്‌ഫോം' },
  };

  const navItems: ReadonlyArray<NavItem> = useMemo(
    () =>
      allowedWorkspaces.map((w) => ({
        id: w.id,
        labelEn: w.id === 'inspector' ? 'Quality Inspection' : w.titleEn,
        labelMl: w.titleMl,
        shortLabelEn: SHORT_NAV_LABELS[w.id].en,
        shortLabelMl: SHORT_NAV_LABELS[w.id].ml,
        icon: WORKSPACE_ICONS[w.id],
        badge: getWorkspaceBadge(w.id),
        group: WORKSPACE_GROUPS[w.id],
      })),
    [allowedWorkspaces, bootstrap]
  );

  const handleSelectWorkspace = (wsId: string): void => {
    const target = wsId as WorkspaceId;
    if (user && !allowedWorkspaceIds.has(target)) {
      return;
    }
    commitActiveWorkspace(target);
    setScreenMode('workspace');
    if (typeof window !== 'undefined') {
      window.history.replaceState({}, '', `/w/${target}`);
    }
  };

  const handleExecuteCommandItem = (item: CommandPaletteItem): void => {
    setCommandPaletteOpen(false);
    if (item.actionType === 'OPEN_WORKSPACE' && item.targetWorkspace) {
      handleSelectWorkspace(item.targetWorkspace);
    } else if (item.actionType === 'OPEN_LEDGER_DRAWER' && canAccessLedger) {
      setLedgerDrawerOpen(true);
    } else if (item.actionType === 'OPEN_UTR_CSV_IMPORT' && canAccessLedger) {
      setLedgerDrawerOpen(true);
      setAutoOpenUtrSignal((n) => n + 1);
    } else if (item.actionType === 'OPEN_PROFILE_DRAWER') {
      setProfileDrawerOpen(true);
      if (token) void loadOperatorProfile(token);
    } else if (item.actionType === 'OPEN_LOGIN') {
      setScreenMode('login');
    } else if (item.actionType === 'OPEN_UI_KIT' && !import.meta.env.PROD) {
      setScreenMode('gallery');
    }
  };

  const activeTenantQueue = useMemo(
    () => (activeTenantId ? queue.filter((a) => a.tenantId === activeTenantId) : queue),
    [queue, activeTenantId]
  );

  const queuedWeighingCount = useMemo(
    () => activeTenantQueue.filter((a) => a.type === 'submit-weighing').length,
    [activeTenantQueue]
  );

  const queuedLedgerApprovalIds = useMemo(
    () =>
      new Set(
        activeTenantQueue
          .filter(
            (a): a is Extract<QueuedOfflineAction, { type: 'approve-ledger' }> =>
              a.type === 'approve-ledger'
          )
          .map((a) => a.payload.reversalId)
      ),
    [activeTenantQueue]
  );

  const handleQueueWeighingAction = useCallback(
    (payload: SubmitWeighingPayload, label: string): void => {
      const tenantId = bootstrap?.tenant?.tenant_id ?? user?.tenantId ?? 'TEN-MUN';
      enqueueAction({
        id: payload.commandId,
        type: 'submit-weighing',
        tenantId,
        createdAt: new Date().toISOString(),
        label,
        payload,
      });
    },
    [bootstrap?.tenant?.tenant_id, user?.tenantId, enqueueAction]
  );

  const handleQueueApproveLedger = useCallback(
    (reversalId: string, label: string): void => {
      const tenantId = bootstrap?.tenant?.tenant_id ?? user?.tenantId ?? 'TEN-MUN';
      enqueueAction({
        id: `CMD-LEDGER-${reversalId}-${Date.now()}`,
        type: 'approve-ledger',
        tenantId,
        createdAt: new Date().toISOString(),
        label,
        payload: { reversalId },
      });
    },
    [bootstrap?.tenant?.tenant_id, user?.tenantId, enqueueAction]
  );

  const networkStatus = useMemo(
    () =>
      resolveNetworkStatusPresentation({
        isOnline,
        recentlyReconnected,
        dismissedOfflineToast,
        queuedCount: activeTenantQueue.length,
        replayingQueue,
      }),
    [isOnline, recentlyReconnected, dismissedOfflineToast, activeTenantQueue.length, replayingQueue]
  );

  const activeNavLabel = useMemo(() => {
    const item = navItems.find((n) => n.id === activeWorkspace);
    if (!item) return activeWorkspace;
    return item.labelEn;
  }, [navItems, activeWorkspace]);

  const breadcrumbSegments = useMemo(
    () =>
      buildWorkspaceBreadcrumbs({
        tenantName: bootstrap?.tenant?.name_en,
        workspaceId: activeWorkspace,
        workspaceLabel: activeNavLabel,
        screenMode,
      }),
    [bootstrap?.tenant?.name_en, activeWorkspace, activeNavLabel, screenMode]
  );

  const currentExportDataset = useMemo(
    () =>
      buildWorkspaceExportDataset({
        workspaceId: activeWorkspace,
        workspaceLabel: activeNavLabel,
        bootstrap,
      }),
    [activeWorkspace, activeNavLabel, bootstrap]
  );

  const handleExportWorkspace = useCallback(
    (format: WorkspaceExportFormat): void => {
      const dataset = buildWorkspaceExportDataset({
        workspaceId: activeWorkspace,
        workspaceLabel: activeNavLabel,
        bootstrap,
      });
      const filename = `${dataset.filenameBase}.${format}`;
      if (format === 'csv') {
        const csvContent = serializeDatasetToCsv(dataset);
        triggerBrowserFileDownload({
          filename,
          mimeType: 'text/csv;charset=utf-8',
          data: csvContent,
        });
      } else {
        const pdfBytes = serializeDatasetToPdfBytes(dataset);
        triggerBrowserFileDownload({
          filename,
          mimeType: 'application/pdf',
          data: pdfBytes,
        });
      }

      if (exportToastTimerRef.current) {
        clearTimeout(exportToastTimerRef.current);
      }
      setExportFeedback({
        title: `Exported ${activeNavLabel} (${format.toUpperCase()})`,
        message: `Downloaded ${filename} (${dataset.rows.length} ${
          dataset.rows.length === 1 ? 'row' : 'rows'
        }).`,
      });
      exportToastTimerRef.current = setTimeout(() => {
        setExportFeedback(null);
        exportToastTimerRef.current = null;
      }, 4500);
    },
    [activeWorkspace, activeNavLabel, bootstrap]
  );

  const shortOperatorName = (user?.fullName ?? 'Capt. Mathew Thomas')
    .replace(/\([^)]*\)/g, '')
    .trim();

  const headerControls = (
    <>
      {networkStatus.status === 'offline' ? (
        <button
          type="button"
          data-testid="header-network-status"
          data-network-status="offline"
          onClick={() => setDismissedOfflineToast(false)}
          aria-label={networkStatus.ariaLabel}
          title={networkStatus.ariaLabel}
          className="h-8 px-2.5 rounded-[var(--radius-control)] bg-[var(--warning-bg)] text-[var(--warning)] border border-[var(--warning)]/40 hover:border-[var(--warning)] inline-flex items-center justify-center gap-1.5 text-xs font-semibold cursor-pointer shrink-0 transition-colors"
        >
          <WifiOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden sm:inline">{networkStatus.shortLabel}</span>
          <span className="sm:hidden">Offline</span>
        </button>
      ) : networkStatus.status === 'reconnected' ? (
        <span
          role="status"
          aria-live="polite"
          data-testid="header-network-status"
          data-network-status="reconnected"
          aria-label={networkStatus.ariaLabel}
          title={networkStatus.ariaLabel}
          className="h-8 px-2.5 rounded-[var(--radius-control)] bg-[var(--decor-aqua-soft)] text-[var(--decor-aqua)] border border-[var(--status-ok-border)] inline-flex items-center justify-center gap-1.5 text-xs font-semibold shrink-0"
        >
          <Wifi className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden sm:inline">{networkStatus.shortLabel}</span>
        </span>
      ) : activeTenantQueue.length > 0 ? (
        <button
          type="button"
          data-testid="header-network-status"
          data-network-status="online-queued"
          onClick={() => {
            if (token && activeTenantId) {
              void replayPendingQueue(token, activeTenantId);
            }
          }}
          aria-label={networkStatus.ariaLabel}
          title={`${networkStatus.ariaLabel} — click to replay now`}
          className="h-8 px-2.5 rounded-[var(--radius-control)] bg-[var(--brand-soft)] text-[var(--brand-soft-fg)] border border-[var(--navy-300)] hover:border-[var(--brand)] inline-flex items-center justify-center gap-1.5 text-xs font-semibold cursor-pointer shrink-0 transition-colors"
        >
          <Wifi className="w-3.5 h-3.5 shrink-0 text-[var(--brand)]" aria-hidden="true" />
          <span className="hidden sm:inline">{networkStatus.shortLabel}</span>
          <span className="sm:hidden">{activeTenantQueue.length}</span>
        </button>
      ) : (
        <span
          role="status"
          data-testid="header-network-status"
          data-network-status={realtimeConnected ? 'live-sync' : 'online'}
          aria-label={realtimeConnected ? `${networkStatus.ariaLabel} · Live multi-device sync active` : networkStatus.ariaLabel}
          title={realtimeConnected ? 'Online · Live multi-device harbour stream connected' : networkStatus.ariaLabel}
          className="h-8 px-1.5 rounded-[var(--radius-control)] text-[var(--decor-aqua)] inline-flex items-center justify-center shrink-0"
        >
          {realtimeConnected ? (
            <Radio className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <Wifi className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          )}
        </span>
      )}

      <button
        type="button"
        data-testid="header-locale-toggle"
        onClick={() => {
          const nextLocale = locale === 'en' ? 'ml' : 'en';
          setLocale(nextLocale);
          if (token) {
            void apiRequest('/api/v1/auth/locale', {
              method: 'POST',
              token,
              body: { locale: nextLocale },
            }).catch((err) => {
              console.warn('Failed to persist locale preference:', err);
            });
          }
        }}
        aria-label={locale === 'en' ? 'Switch to Malayalam' : 'Switch to English'}
        title={locale === 'en' ? 'Switch to Malayalam (മലയാളം)' : 'Switch to English'}
        className="h-8 px-2.5 rounded-[var(--radius-control)] bg-transparent hover:bg-[var(--tint-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] inline-flex items-center justify-center gap-1.5 text-[12.5px] font-medium cursor-pointer shrink-0 transition-colors"
      >
        <Languages className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" aria-hidden="true" />
        <span>{locale === 'en' ? 'മലയാളം' : 'EN'}</span>
      </button>

      <PWAInstallButton />

      <button
        type="button"
        onClick={() => {
          setCommandPaletteInitialScope('all');
          setCommandPaletteOpen(true);
        }}
        aria-label="Open Command Palette"
        title="Command Palette (⌘K)"
        className="hidden sm:inline-flex h-8 w-8 rounded-[var(--radius-control)] bg-transparent hover:bg-[var(--tint-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] items-center justify-center cursor-pointer shrink-0 transition-colors"
      >
        <Search className="w-4 h-4" />
      </button>

      {screenMode === 'workspace' && (
        <div className="hidden sm:block shrink-0">
          <WorkspaceExportMenu
            workspaceLabel={activeNavLabel}
            rowCount={currentExportDataset.rows.length}
            disabled={!bootstrap || !isActiveWorkspaceAuthorized}
            onExport={handleExportWorkspace}
          />
        </div>
      )}

      {!import.meta.env.PROD && (
        <div className="hidden xl:block shrink-0">
          <select
            aria-label="Switch Role Persona (Demo Mode)"
            value={user?.role ?? 'HARBOUR_ADMIN'}
            onChange={(e) => {
              const nextRole = e.target.value as Role;
              void handlePersonaSwitch(nextRole);
            }}
            className="h-8 px-2 rounded-[var(--radius-control)] bg-transparent hover:bg-[var(--tint-hover)] text-[12.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-transparent focus:outline-none focus:border-[var(--control-border)] focus:bg-white cursor-pointer transition-colors"
          >
            <option value="HARBOUR_ADMIN">HMS Admin</option>
            <option value="ACCOUNTANT">Accountant</option>
            <option value="WEIGHING_OPERATOR">Weighing</option>
            <option value="LICENSED_AUCTIONEER">Auctioneer</option>
            <option value="WHOLESALE_BUYER">Buyer #101</option>
            <option value="FISHERMAN_BOAT_OWNER">Vessel Owner</option>
            <option value="AUTHORIZED_INSPECTOR">QC Inspector</option>
            <option value="SUPER_ADMIN">Super Admin</option>
          </select>
        </div>
      )}

      <span className="hidden sm:block h-4 w-px bg-[var(--border-hair)] mx-1 shrink-0" aria-hidden="true" />

      {canAccessLedger && (
        <button
          type="button"
          onClick={() => setLedgerDrawerOpen(true)}
          aria-label="Open Ledger Inspector"
          className="hidden sm:inline-flex h-8 px-3 rounded-[var(--radius-control)] bg-[var(--brand-soft)] hover:bg-[var(--navy-100)] text-[var(--brand)] items-center justify-center gap-1.5 text-[12.5px] font-semibold transition-colors cursor-pointer shrink-0"
        >
          <BookOpen className="w-3.5 h-3.5 shrink-0" />
          <span>Ledger</span>
        </button>
      )}

      <button
        type="button"
        onClick={() => {
          setProfileFeedback(null);
          setProfileDrawerOpen(true);
          if (token) void loadOperatorProfile(token);
        }}
        title={`${shortOperatorName} (${activeRoleMeta.shortBadge})`}
        aria-label="Open Operator Profile & Session Settings"
        className="ml-0.5 h-8 w-8 rounded-full bg-[var(--brand)] hover:bg-[var(--brand-hover)] text-white text-[11px] font-semibold inline-flex items-center justify-center transition-colors cursor-pointer shrink-0"
      >
        {activeInitials}
      </button>
    </>
  );

  const displayedOperators: ReadonlyArray<OperatorRow> = bootstrap?.users ?? [];
  const allTenants = bootstrap?.allTenants ?? [];
  const canOnboardTenant = user?.role === 'SUPER_ADMIN' || !import.meta.env.PROD;

  const sidebarTenantSwitcher = (
    <div className="pt-2.5 pb-1 border-t border-[var(--sidebar-border)] flex flex-col gap-1.5">
      <div className="px-2 flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-[var(--text-muted)]">
          Harbour
        </span>
        {canOnboardTenant && (
          <button
            type="button"
            data-testid="sidebar-onboard-harbour-btn"
            onClick={() => setOnboardingOpen(true)}
            className="text-[11px] font-semibold text-[var(--brand)] hover:text-[var(--brand-hover)] inline-flex items-center gap-0.5 cursor-pointer transition-colors"
          >
            <Plus className="w-3 h-3" />
            Onboard Harbour
          </button>
        )}
      </div>

      {allTenants.length > 1 ? (
        <select
          aria-label="Switch active harbour tenant"
          disabled={tenantSwitching}
          value={bootstrap?.tenant?.tenant_id ?? user?.tenantId ?? ''}
          onChange={(e) => {
            const nextId = e.target.value;
            if (nextId && nextId !== bootstrap?.tenant?.tenant_id) {
              void handleSwitchTenant(nextId);
            }
          }}
          className="w-full h-8 px-2 rounded-[var(--radius-control)] bg-[var(--sidebar-surface)] hover:bg-[var(--sidebar-hover)] border border-[var(--border-hair)] text-[12.5px] font-semibold text-[var(--sidebar-text)] cursor-pointer focus:outline-none focus:border-[var(--brand)] transition-colors"
        >
          {allTenants.map((ten) => (
            <option key={ten.tenant_id} value={ten.tenant_id}>
              {ten.name_en}
            </option>
          ))}
        </select>
      ) : (
        <div className="px-2 py-0.5 text-[12.5px] font-semibold text-[var(--sidebar-text)] leading-snug">
          {bootstrap?.tenant?.name_en ?? 'Munambam Fishing Harbour'}
        </div>
      )}
    </div>
  );

  if (screenMode === 'login') {
    return (
      <>
        <LoginPortalScreen
          user={user}
          phoneInput={phoneInput}
          onChangePhoneInput={setPhoneInput}
          otpInput={otpInput}
          onChangeOtpInput={setOtpInput}
          devEchoOtp={devEchoOtp}
          authError={authError}
          onDismissAuthError={() => setAuthError(null)}
          authSuccess={authSuccess}
          onDismissAuthSuccess={() => setAuthSuccess(null)}
          onRequestOtp={handleRequestOtp}
          onVerifyOtp={handleVerifyOtp}
          displayedOperators={displayedOperators}
          onPersonaSwitch={handlePersonaSwitch}
          onBackToWorkspace={() => setScreenMode('workspace')}
          onOpenActiveProfile={() => {
            setScreenMode('workspace');
            setProfileDrawerOpen(true);
          }}
          {...(canOnboardTenant
            ? { onOpenOnboarding: () => setOnboardingOpen(true) }
            : {})}
        />
        <TenantOnboardingWizard
          open={onboardingOpen}
          onClose={() => setOnboardingOpen(false)}
          token={token}
          currentUserRole={user?.role ?? null}
          existingTenants={allTenants}
          onProvisionComplete={handleOnboardingComplete}
        />
      </>
    );
  }

  const ShellComponent = docksideMobileLayout ? DocksideShell : AppShell;

  const handleBreadcrumbTenantClick: (() => void) | undefined = allowedWorkspaceIds.has('platform')
    ? () => handleSelectWorkspace('platform')
    : allowedWorkspaceIds.has('harbour')
      ? () => handleSelectWorkspace('harbour')
      : undefined;

  const handleBreadcrumbGroupClick = (groupId: WorkspaceGroup): void => {
    setCommandPaletteInitialScope(groupId);
    setCommandPaletteOpen(true);
  };

  const headerBreadcrumbs = (
    <WorkspaceBreadcrumbs
      segments={breadcrumbSegments}
      onClickTenant={handleBreadcrumbTenantClick}
      onClickGroup={handleBreadcrumbGroupClick}
    />
  );

  const masterdataStaleness = useMemo(
    () =>
      computeMasterdataStaleness({
        cachedAtIso: snapshotMeta.cachedAtIso ?? bootstrap?.snapshotGeneratedAt ?? null,
        versionStamp: snapshotMeta.versionStamp ?? bootstrap?.masterdataVersion ?? null,
        isOnline,
        servingFromCache: snapshotMeta.fromCache,
        nowMs: stalenessClockMs,
      }),
    [
      snapshotMeta.cachedAtIso,
      snapshotMeta.versionStamp,
      snapshotMeta.fromCache,
      bootstrap?.snapshotGeneratedAt,
      bootstrap?.masterdataVersion,
      isOnline,
      stalenessClockMs,
    ]
  );

  const cachedCounts = useMemo(
    () => (bootstrap ? extractCachedMasterdataCounts(bootstrap) : null),
    [bootstrap]
  );

  const hasTopBarToasts = Boolean(
    masterdataStaleness.showBanner ||
      (networkStatus.toast && !(networkStatus.status === 'reconnected' && queueSyncFeedback)) ||
      queueSyncFeedback ||
      exportFeedback ||
      liveSyncNotice
  );

  const workspaceTopBar = hasTopBarToasts ? (
    <div className="flex flex-col gap-3 no-print">
      {masterdataStaleness.showBanner && (
        <div
          role="status"
          aria-live="polite"
          data-testid="masterdata-staleness-banner"
          data-staleness-severity={masterdataStaleness.severity}
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-card)] border border-[var(--warning)]/40 bg-[var(--warning-bg)] px-4 py-2.5 text-xs text-[var(--ink-900)]"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <WifiOff className="w-4 h-4 shrink-0 text-[var(--warning)]" aria-hidden="true" />
            <div className="min-w-0">
              <p className="font-semibold text-[var(--ink-900)]">
                {masterdataStaleness.summary}
              </p>
              {cachedCounts && (
                <p className="text-[11px] text-[var(--ink-600)] mt-0.5">
                  Cached snapshot: {cachedCounts.vessels} vessels · {cachedCounts.species} species ·{' '}
                  {cachedCounts.buyers} buyers · {cachedCounts.openLots} open lots
                </p>
              )}
            </div>
          </div>
          {isOnline && token && (
            <button
              type="button"
              data-testid="refresh-masterdata-snapshot-btn"
              onClick={() => {
                void loadBootstrap(token).catch(() => {
                  setBootstrapRefreshing(false);
                });
              }}
              disabled={bootstrapRefreshing}
              className="h-8 px-3 rounded-[var(--radius-control)] border border-[var(--line-300)] bg-[var(--surface-1)] text-xs font-semibold text-[var(--ink-900)] hover:border-[var(--brand)] cursor-pointer shrink-0 disabled:opacity-60"
            >
              {bootstrapRefreshing ? 'Refreshing…' : 'Refresh Masterdata'}
            </button>
          )}
        </div>
      )}
      {networkStatus.toast &&
        !(networkStatus.status === 'reconnected' && queueSyncFeedback) && (
        <div data-testid="network-status-toast">
          <Toast
            tone={networkStatus.toast.tone}
            title={networkStatus.toast.title}
            message={networkStatus.toast.message}
            onDismiss={() => {
              if (networkStatus.status === 'offline') {
                setDismissedOfflineToast(true);
              } else {
                setRecentlyReconnected(false);
              }
            }}
          />
        </div>
      )}
      {queueSyncFeedback && (
        <div data-testid="offline-queue-sync-toast">
          <Toast
            tone={queueSyncFeedback.tone}
            title={queueSyncFeedback.title}
            message={queueSyncFeedback.message}
            onDismiss={() => setQueueSyncFeedback(null)}
          />
        </div>
      )}
      {exportFeedback && (
        <div data-testid="workspace-export-toast">
          <Toast
            tone="ok"
            title={exportFeedback.title}
            message={exportFeedback.message}
            onDismiss={() => setExportFeedback(null)}
          />
        </div>
      )}
      {liveSyncNotice && (
        <div data-testid="realtime-sync-toast">
          <Toast
            tone="info"
            title="Live Harbour Update"
            message={`${liveSyncNotice.summary}${liveSyncNotice.actorName ? ` · ${liveSyncNotice.actorName}` : ''}`}
            onDismiss={() => setLiveSyncNotice(null)}
          />
        </div>
      )}
    </div>
  ) : undefined;

  return (
    <ShellComponent
      brandSubtitle={bootstrap?.tenant?.name_en ?? 'Munambam HMS'}
      navItems={navItems}
      activeNavId={activeWorkspace}
      onSelectNav={handleSelectWorkspace}
      lang={lang}
      headerLeft={headerBreadcrumbs}
      headerRight={headerControls}
      sidebarHeaderExtra={sidebarTenantSwitcher}
      workspaceTopBar={workspaceTopBar}
      refreshing={bootstrapRefreshing || tenantSwitching}
      refreshingLabel={t('workspaces.syncingData')}
      operatorCard={{
        initials: activeInitials,
        fullName: shortOperatorName,
        roleBadge: activeRoleMeta.shortBadge,
        phoneE164: user?.phoneE164 ?? '—',
        onOpenProfile: () => {
          setProfileFeedback(null);
          setProfileDrawerOpen(true);
          if (token) void loadOperatorProfile(token);
        },
      }}
    >
      {screenMode === 'gallery' && DevDesignSystemGalleryScreen ? (
        <React.Suspense
          fallback={
            <EmptyState
              title="Loading HarbourOS UI Kit…"
              description="Initializing design system tokens and component gallery."
            />
          }
        >
          <DevDesignSystemGalleryScreen
            docksideMobileLayout={docksideMobileLayout}
            onToggleDocksideLayout={() => setDocksideMobileLayout((prev) => !prev)}
            onOpenOverlayModal={() => setGalleryModalOpen(true)}
            onOpenProfileDrawer={() => setProfileDrawerOpen(true)}
            goldenVectorRows={GOLDEN_VECTOR_ROWS}
          />
        </React.Suspense>
      ) : !bootstrap || !token ? (
        <WorkspaceSkeleton workspace={activeWorkspace} label={t('workspaces.loadingHarbour')} />
      ) : !isActiveWorkspaceAuthorized && user ? (
        <div data-testid="rbac-access-restricted">
          <EmptyState
            title="Access Restricted by Role Policy"
            description={`Your signed-in role (${activeRoleMeta.titleEn}) does not have permission to open the "${activeWorkspace}" workspace.`}
            action={
              <Button
                variant="primary"
                size="sm"
                onClick={() => handleSelectWorkspace(ROLE_DEFAULT_WORKSPACE[user.role])}
              >
                Return to {activeRoleMeta.defaultWorkspace} workspace
              </Button>
            }
          />
        </div>
      ) : (
        <ErrorBoundary
          contextLabel={activeNavLabel}
          title={t('errors.workspaceTitle')}
          description={t('errors.workspaceDescription')}
          retryLabel={t('errors.tryAgain')}
          reloadLabel={t('errors.reloadPage')}
          detailsLabel={t('errors.technicalDetails')}
          resetKeys={[activeWorkspace, user?.userId, screenMode, bootstrap]}
          testId="workspace-error-boundary"
          onReset={() => (token ? loadBootstrap(token) : undefined)}
          secondaryAction={
            user && activeWorkspace !== ROLE_DEFAULT_WORKSPACE[user.role]
              ? {
                  label: t('errors.returnToDefaultWorkspace'),
                  onClick: () => handleSelectWorkspace(ROLE_DEFAULT_WORKSPACE[user.role]),
                }
              : undefined
          }
        >
          <React.Suspense
            fallback={
              <WorkspaceSkeleton workspace={activeWorkspace} label={t('workspaces.loadingWorkspace')} />
            }
          >
            {activeWorkspace === 'weighing' && (
              <WeighingWorkspace
                data={bootstrap}
                token={token}
                loading={personaSwitching}
                refreshing={bootstrapRefreshing || replayingQueue}
                browserOnline={isOnline}
                queuedWeighingCount={queuedWeighingCount}
                onQueueWeighingAction={handleQueueWeighingAction}
                onReplayQueue={
                  activeTenantId
                    ? () => replayPendingQueue(token, activeTenantId)
                    : undefined
                }
                onRefresh={() => loadBootstrap(token)}
              />
            )}
            {activeWorkspace === 'pit' && (
              <PitWorkspace
                data={bootstrap}
                token={token}
                realtimeTick={realtimeTick}
                loading={personaSwitching}
                refreshing={bootstrapRefreshing}
                onRefresh={() => loadBootstrap(token)}
              />
            )}
            {activeWorkspace === 'buyer' && (
              <BuyerWorkspace
                data={bootstrap}
                token={token}
                realtimeTick={realtimeTick}
                currentUserEntityRefId={user?.entityRefId ?? null}
                loading={personaSwitching}
                refreshing={bootstrapRefreshing}
                onRefresh={() => loadBootstrap(token)}
              />
            )}
            {activeWorkspace === 'fisher' && (
              <FisherWorkspace
                data={bootstrap}
                currentUserEntityRefId={user?.entityRefId ?? null}
                loading={personaSwitching}
                refreshing={bootstrapRefreshing}
              />
            )}
            {activeWorkspace === 'inspector' && (
              <InspectorWorkspace
                data={bootstrap}
                token={token}
                loading={personaSwitching}
                refreshing={bootstrapRefreshing}
                onRefresh={() => loadBootstrap(token)}
              />
            )}
            {activeWorkspace === 'harbour' && (
              <HarbourWorkspace
                data={bootstrap}
                token={token}
                loading={personaSwitching}
                refreshing={bootstrapRefreshing || replayingQueue}
                browserOnline={isOnline}
                queuedLedgerApprovalIds={queuedLedgerApprovalIds}
                onQueueApproveLedger={handleQueueApproveLedger}
                onRefresh={() => loadBootstrap(token)}
              />
            )}
            {activeWorkspace === 'platform' && (
              <PlatformWorkspace
                data={bootstrap}
                token={token}
                loading={personaSwitching || tenantSwitching}
                onRefresh={() => loadBootstrap(token)}
                onSwitchTenant={handleSwitchTenant}
                onSwitchRoleDashboard={(role) => handlePersonaSwitch(role)}
                onOpenOnboarding={() => setOnboardingOpen(true)}
              />
            )}
          </React.Suspense>
        </ErrorBoundary>
      )}

      <OperatorProfileDrawer
        open={profileDrawerOpen}
        onClose={() => setProfileDrawerOpen(false)}
        token={token}
        user={user}
        demoMode={Boolean(bootstrap?.demoMode)}
        profileTab={profileTab}
        onChangeTab={setProfileTab}
        profileData={profileData}
        profileLoading={profileLoading}
        editFullName={editFullName}
        onChangeFullName={setEditFullName}
        editPhoneE164={editPhoneE164}
        onChangePhoneE164={setEditPhoneE164}
        profileSaving={profileSaving}
        profileFeedback={profileFeedback}
        onDismissFeedback={() => setProfileFeedback(null)}
        onSaveProfile={handleSaveProfile}
        onPersonaSwitch={handlePersonaSwitch}
        onSelectWorkspace={handleSelectWorkspace}
        onSignOut={async () => {
          try {
            await fetch('/api/v1/auth/logout', {
              method: 'POST',
              credentials: 'include',
            });
          } catch (err) {
            console.warn('Server logout revocation failed; clearing local session', err);
          }
          clearStoredSession(getBrowserLocalStorage());
          void getMasterdataCacheAdapter().clear();
          setToken(null);
          setUser(null);
          setBootstrap(null);
          setSnapshotMeta({ versionStamp: null, cachedAtIso: null, fromCache: false });
          setProfileData(null);
          setProfileDrawerOpen(false);
          setScreenMode('login');
          if (typeof window !== 'undefined') {
            window.history.replaceState({}, '', '/login');
          }
        }}
        onOpenFullLoginPortal={() => {
          setProfileDrawerOpen(false);
          setScreenMode('login');
          if (typeof window !== 'undefined') {
            window.history.replaceState({}, '', '/login');
          }
        }}
      />

      {canAccessLedger && (
        <LedgerInspectorDrawer
          open={ledgerDrawerOpen}
          onClose={() => setLedgerDrawerOpen(false)}
          bootstrap={bootstrap}
          token={token}
          goldenVectorRows={GOLDEN_VECTOR_ROWS}
          autoOpenUtrMapperSignal={autoOpenUtrSignal}
          onRefresh={async () => {
            if (token) {
              await Promise.all([
                loadBootstrap(token),
                loadOperatorProfile(token),
              ]);
            }
          }}
        />
      )}

      <CommandPaletteModal
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        bootstrap={bootstrap}
        allowedWorkspaceIds={allowedWorkspaceIds}
        activeWorkspace={activeWorkspace}
        canAccessLedger={canAccessLedger}
        initialScope={commandPaletteInitialScope}
        onExecuteItem={handleExecuteCommandItem}
      />

      <Modal
        open={galleryModalOpen}
        onClose={() => setGalleryModalOpen(false)}
        title="HarbourOS Design System Overlay"
        description="16px radius card surface with --shadow-overlay and pill actions"
        footer={
          <Button variant="primary" onClick={() => setGalleryModalOpen(false)}>
            Done
          </Button>
        }
      >
        <div className="flex items-start gap-3">
          <CheckCircle2 className="w-5 h-5 text-[var(--brand)] shrink-0 mt-0.5" />
          <p className="text-sm text-[var(--text-secondary)]">
            Every interactive control in HarbourOS uses high-contrast <code>var(--border-strong)</code> (3.57:1 on <code>var(--bg-app)</code>) and pill geometry (<code>--radius-pill: 9999px</code>) with zero green tokens anywhere in the codebase.
          </p>
        </div>
      </Modal>
      <TenantOnboardingWizard
        open={onboardingOpen}
        onClose={() => setOnboardingOpen(false)}
        token={token}
        currentUserRole={user?.role ?? null}
        existingTenants={allTenants}
        onProvisionComplete={handleOnboardingComplete}
      />
    </ShellComponent>
  );
};
