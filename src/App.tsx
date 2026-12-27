import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import {
  collection,
  doc,
  limit,
  onSnapshot,
  query,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  Bell,
  CheckSquare,
  CreditCard,
  LayoutGrid,
  Menu,
  MessageCircle,
  ShieldCheck,
  X,
} from 'lucide-react';
import { auth, db, handleFirestoreError, OperationType } from './firebase';
import { apiFetch, ApiError } from './lib/api';
import { getTodayLocalIso } from './lib/dates';
import { compareMatrixTasks } from './lib/taskOrder';
import { TOKEN_CONFIG, type PlanTier, type QuadrantKey, type TokenSnapshot } from './config/tokens';
import { AuthScreen } from './components/AuthScreen';
import { BrandLogo } from './components/BrandLogo';
import { MatrixView, type MatrixTask } from './components/MatrixView';
import { ChatBubble, type ChatMessageItem } from './components/ChatBubble';
import { TelegramView } from './components/TelegramView';
import { MicrosoftTodoView } from './components/MicrosoftTodoView';
import { PlansView, type BankDetailsDoc, type PaymentRecord } from './components/PlansView';
import { AdminPaymentsView, type FeedbackRecord } from './components/AdminPaymentsView';
import { AccountView } from './components/AccountView';
import { UserAvatarMenu } from './components/UserAvatarMenu';

type NavSection = 'matrix' | 'telegram' | 'microsoft' | 'plans' | 'account' | 'payments';

const VALID_SECTIONS = new Set<NavSection>([
  'matrix',
  'telegram',
  'microsoft',
  'plans',
  'account',
  'payments',
]);

function readRequestedSectionFromUrl(): NavSection | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const raw = (params.get('section') || window.location.hash.replace(/^#/, '')).trim().toLowerCase();
  if (VALID_SECTIONS.has(raw as NavSection)) {
    return raw as NavSection;
  }
  return null;
}

interface IntegrationState {
  geminiConfigured: boolean;
  telegramConfigured: boolean;
  telegramMissingSecrets: string[];
  microsoftConfigured: boolean;
  microsoftMissingSecrets: string[];
  adminConfigured: boolean;
  msRedirectUri: string;
  telegramWebhookUrl: string;
  isPreviewEnvironment?: boolean;
  bankConfigured?: boolean;
  bankMissingFields?: string[];
}

interface UserProfileState {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  isAdmin: boolean;
  telegramLinked: boolean;
  telegramUsername: string | null;
  msConnected: boolean;
  msSyncWarning: string | null;
}

interface UserNotification {
  id: string;
  title: string;
  body: string;
  read: boolean;
}

function toTimestampMs(val: unknown): number {
  if (val instanceof Timestamp) return val.toMillis();
  if (val && typeof val === 'object' && 'seconds' in val) {
    return Number((val as { seconds: number }).seconds) * 1000;
  }
  return 0;
}

function formatDocDate(val: unknown): string {
  const ms = toTimestampMs(val);
  if (!ms) return 'Reciente';
  return new Intl.DateTimeFormat('es-MX', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ms));
}

function deriveTokenSnapshotFromUserDoc(data: Record<string, unknown>): TokenSnapshot {
  const nowMs = Date.now();
  const isAdmin = Boolean(data['isAdmin']);
  let plan: PlanTier = isAdmin ? 'premium' : data['plan'] === 'premium' ? 'premium' : 'free';
  let premiumUntil = typeof data['premiumUntil'] === 'string' && data['premiumUntil'] ? data['premiumUntil'] : null;

  if (!isAdmin && plan === 'premium') {
    const expMs = premiumUntil ? Date.parse(premiumUntil) : NaN;
    if (Number.isNaN(expMs) || expMs <= nowMs) {
      plan = 'free';
      premiumUntil = null;
    }
  }

  const limits = TOKEN_CONFIG.plans[plan];
  let dailyUsed = typeof data['dailyUsed'] === 'number' ? data['dailyUsed'] : 0;
  let dailyResetAt = typeof data['dailyResetAt'] === 'string' && data['dailyResetAt'] ? data['dailyResetAt'] : null;
  if (!dailyResetAt || Number.isNaN(Date.parse(dailyResetAt)) || Date.parse(dailyResetAt) <= nowMs) {
    dailyUsed = 0;
    dailyResetAt = null;
  }

  let weeklyUsed = typeof data['weeklyUsed'] === 'number' ? data['weeklyUsed'] : 0;
  let weeklyResetAt = typeof data['weeklyResetAt'] === 'string' && data['weeklyResetAt'] ? data['weeklyResetAt'] : null;
  if (!weeklyResetAt || Number.isNaN(Date.parse(weeklyResetAt)) || Date.parse(weeklyResetAt) <= nowMs) {
    weeklyUsed = 0;
    weeklyResetAt = null;
  }

  return {
    plan,
    isAdmin,
    premiumUntil,
    dailyLimit: limits.dailyLimit,
    dailyUsed,
    dailyRemaining: Math.max(0, limits.dailyLimit - dailyUsed),
    dailyResetAt,
    weeklyLimit: limits.weeklyLimit,
    weeklyUsed,
    weeklyRemaining: Math.max(0, limits.weeklyLimit - weeklyUsed),
    weeklyResetAt,
  };
}

const SIDEBAR_STORAGE_KEY = 'matriz_sidebar_open';

function readInitialDesktopSidebarOpen(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const saved = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);
    if (saved === 'false') return false;
    if (saved === 'true') return true;
  } catch {
    // Ignore storage access errors
  }
  return true;
}

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [activeNav, setActiveNav] = useState<NavSection>(
    () => readRequestedSectionFromUrl() || 'matrix',
  );
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState<boolean>(
    readInitialDesktopSidebarOpen,
  );
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [selectedDate, setSelectedDate] = useState<string>(getTodayLocalIso);
  const [profile, setProfile] = useState<UserProfileState | null>(null);
  const [tokens, setTokens] = useState<TokenSnapshot | null>(null);
  const [integrations, setIntegrations] = useState<IntegrationState>({
    geminiConfigured: true,
    telegramConfigured: false,
    telegramMissingSecrets: [],
    microsoftConfigured: false,
    microsoftMissingSecrets: [],
    adminConfigured: false,
    msRedirectUri: '',
    telegramWebhookUrl: '',
    isPreviewEnvironment: false,
    bankConfigured: false,
    bankMissingFields: [],
  });
  const [serverBannerError, setServerBannerError] = useState<string | null>(null);

  // Real-time Firestore state + server Secrets bank details
  const [tasks, setTasks] = useState<MatrixTask[]>([]);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [bankDetails, setBankDetails] = useState<BankDetailsDoc | null>(null);
  const [bankMissingFields, setBankMissingFields] = useState<string[]>([]);
  const [payments, setPayments] = useState<PaymentRecord[]>([]);
  const [feedbackList, setFeedbackList] = useState<FeedbackRecord[]>([]);
  const [notifications, setNotifications] = useState<UserNotification[]>([]);

  // Microsoft export shared state
  const [msExporting, setMsExporting] = useState(false);
  const [msStatusMessage, setMsStatusMessage] = useState<string | null>(null);
  const [msErrorMessage, setMsErrorMessage] = useState<string | null>(null);

  // Persist desktop sidebar preference across visits
  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, desktopSidebarOpen ? 'true' : 'false');
    } catch {
      // Ignore storage access errors
    }
  }, [desktopSidebarOpen]);

  // Close mobile drawer on Escape
  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileMenuOpen]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setFirebaseUser(u);
      setAuthReady(true);
      if (!u) {
        setProfile(null);
        setTokens(null);
        setTasks([]);
        setMessages([]);
        setBankDetails(null);
        setBankMissingFields([]);
        setPayments([]);
        setFeedbackList([]);
        setNotifications([]);
        setServerBannerError(null);
        setActiveNav(readRequestedSectionFromUrl() || 'matrix');
      }
    });
    return unsub;
  }, []);

  const refreshMe = useCallback(async () => {
    if (!auth.currentUser) return;
    try {
      const data = await apiFetch<{
        user: UserProfileState;
        tokens: TokenSnapshot;
        integrations: IntegrationState;
      }>('/api/me');
      setProfile(data.user);
      setTokens(data.tokens);
      setIntegrations(data.integrations);
      setServerBannerError(null);
    } catch (err) {
      if (err instanceof ApiError) {
        setServerBannerError(err.message);
      }
      // Keep minimal fallback profile from Firebase Auth so UI remains usable
      const u = auth.currentUser;
      setProfile((prev) =>
        prev || {
          uid: u.uid,
          email: u.email || '',
          emailVerified: u.emailVerified,
          displayName: u.displayName || u.email?.split('@')[0] || 'Usuario',
          isAdmin: false,
          telegramLinked: false,
          telegramUsername: null,
          msConnected: false,
          msSyncWarning: null,
        },
      );
    }
  }, []);

  useEffect(() => {
    if (authReady && firebaseUser) {
      void refreshMe();
    }
  }, [authReady, firebaseUser, refreshMe]);

  const uid = firebaseUser?.uid;
  const isAdmin = Boolean(profile?.isAdmin);

  // 1. Live listener on users/{uid} (syncs tokens, plan, telegram & ms connection live!)
  useEffect(() => {
    if (!authReady || !uid) return;
    const path = `users/${uid}`;
    const unsub = onSnapshot(
      doc(db, 'users', uid),
      (snap) => {
        if (!snap.exists()) return;
        const data = snap.data() as Record<string, unknown>;
        setTokens(deriveTokenSnapshotFromUserDoc(data));
        setProfile((prev) =>
          prev
            ? {
                ...prev,
                displayName: String(data['displayName'] || prev.displayName),
                telegramLinked: Boolean(data['telegramLinked']),
                telegramUsername:
                  typeof data['telegramUsername'] === 'string' ? data['telegramUsername'] : null,
                msConnected: Boolean(data['msConnected']),
                msSyncWarning:
                  typeof data['msSyncWarning'] === 'string' && data['msSyncWarning']
                    ? data['msSyncWarning']
                    : null,
              }
            : prev,
        );
      },
      (error) => handleFirestoreError(error, OperationType.GET, path),
    );
    return unsub;
  }, [authReady, uid]);

  // 2. Live listener on tasks for selectedDate
  useEffect(() => {
    if (!authReady || !uid) return;
    const q = query(
      collection(db, 'tasks'),
      where('userId', '==', uid),
      where('date', '==', selectedDate),
      limit(200),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              userId: String(data['userId'] || uid),
              title: String(data['title'] || ''),
              quadrant: (data['quadrant'] as QuadrantKey) || 'q4',
              date: String(data['date'] || selectedDate),
              completed: Boolean(data['completed']),
              source: (data['source'] as 'app' | 'telegram' | 'manual') || 'app',
              batchId: String(data['batchId'] || ''),
              msTaskId: String(data['msTaskId'] || ''),
              sortOrder:
                typeof data['sortOrder'] === 'number' && Number.isFinite(data['sortOrder'])
                  ? (data['sortOrder'] as number)
                  : undefined,
              createdAtMs: toTimestampMs(data['createdAt']),
            };
          })
          .sort(compareMatrixTasks);
        setTasks(list);
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'tasks'),
    );
    return unsub;
  }, [authReady, uid, selectedDate]);

  // 3. Live listener on chat messages (shared between web & Telegram)
  useEffect(() => {
    if (!authReady || !uid) return;
    const q = query(collection(db, 'messages'), where('userId', '==', uid), limit(80));
    const unsub = onSnapshot(
      q,
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              role: (data['role'] as 'user' | 'assistant') || 'assistant',
              content: String(data['content'] || ''),
              inputType:
                (data['inputType'] as 'text' | 'audio' | 'image' | 'rewrite' | 'system') || 'text',
              source: (data['source'] as 'app' | 'telegram') || 'app',
              tokenFooter: String(data['tokenFooter'] || ''),
              date: String(data['date'] || ''),
              batchId: String(data['batchId'] || ''),
              undone: Boolean(data['undone']),
              originalUserInput: String(data['originalUserInput'] || ''),
              feedbackVote: (data['feedbackVote'] as 'none' | 'like' | 'dislike') || 'none',
              feedbackReason: String(data['feedbackReason'] || ''),
              _createdAtMs: toTimestampMs(data['createdAt']),
            };
          })
          .sort((a, b) => a._createdAtMs - b._createdAtMs)
          .map(({ _createdAtMs: _unused, ...rest }) => rest);
        setMessages(list);
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'messages'),
    );
    return unsub;
  }, [authReady, uid]);

  // 4. Load bank details strictly from server Secrets (authenticated users only)
  useEffect(() => {
    if (!authReady || !uid) return;
    let cancelled = false;
    apiFetch<{
      configured: boolean;
      missingFields: string[];
      details: BankDetailsDoc | null;
    }>('/api/payments/bank-details')
      .then((res) => {
        if (cancelled) return;
        setBankDetails(res.details || null);
        setBankMissingFields(res.missingFields || []);
      })
      .catch(() => {
        if (cancelled) return;
        setBankDetails(null);
      });
    return () => {
      cancelled = true;
    };
  }, [authReady, uid]);

  // 5. Live listener on payments (admin gets all for live bell badge; user gets own)
  useEffect(() => {
    if (!authReady || !uid || !profile) return;
    const q = isAdmin
      ? query(collection(db, 'payments'), limit(100))
      : query(collection(db, 'payments'), where('userId', '==', uid), limit(30));

    const unsub = onSnapshot(
      q,
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              userId: String(data['userId'] || ''),
              userEmail: String(data['userEmail'] || ''),
              userName: String(data['userName'] || 'Usuario'),
              amountMxn:
                typeof data['amountMxn'] === 'number'
                  ? data['amountMxn']
                  : TOKEN_CONFIG.payment.priceMxn,
              status: (data['status'] as 'pending' | 'approved' | 'rejected') || 'pending',
              proofDataUrl: typeof data['proofDataUrl'] === 'string' ? data['proofDataUrl'] : null,
              rejectionReason: String(data['rejectionReason'] || ''),
              source: (data['source'] as 'app' | 'telegram') || 'app',
              createdAtText: formatDocDate(data['createdAt']),
              _createdAtMs: toTimestampMs(data['createdAt']),
            };
          })
          .sort((a, b) => b._createdAtMs - a._createdAtMs)
          .map(({ _createdAtMs: _unused, ...rest }) => rest);
        setPayments(list);
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'payments'),
    );
    return unsub;
  }, [authReady, uid, isAdmin, profile]);

  // 6. Live listener on feedback (admin only)
  useEffect(() => {
    if (!authReady || !uid || !isAdmin) {
      setFeedbackList([]);
      return;
    }
    const q = query(collection(db, 'feedback'), limit(100));
    const unsub = onSnapshot(
      q,
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              userId: String(data['userId'] || ''),
              userEmail: String(data['userEmail'] || ''),
              messageId: String(data['messageId'] || ''),
              assistantText: String(data['assistantText'] || ''),
              vote: (data['vote'] as 'like' | 'dislike') || 'like',
              reason: String(data['reason'] || ''),
              source: (data['source'] as 'app' | 'telegram') || 'app',
              createdAtText: formatDocDate(data['createdAt']),
              _createdAtMs: toTimestampMs(data['createdAt']),
            };
          })
          .sort((a, b) => b._createdAtMs - a._createdAtMs)
          .map(({ _createdAtMs: _unused, ...rest }) => rest);
        setFeedbackList(list);
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'feedback'),
    );
    return unsub;
  }, [authReady, uid, isAdmin]);

  // 7. Live listener on notifications
  useEffect(() => {
    if (!authReady || !uid) return;
    const q = query(collection(db, 'notifications'), where('userId', '==', uid), limit(20));
    const unsub = onSnapshot(
      q,
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              title: String(data['title'] || ''),
              body: String(data['body'] || ''),
              read: Boolean(data['read']),
              _createdAtMs: toTimestampMs(data['createdAt']),
            };
          })
          .filter((n) => !n.read)
          .sort((a, b) => b._createdAtMs - a._createdAtMs)
          .map(({ _createdAtMs: _unused, ...rest }) => rest);
        setNotifications(list);
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'notifications'),
    );
    return unsub;
  }, [authReady, uid]);

  const handleDismissNotification = async (notifId: string) => {
    try {
      await updateDoc(doc(db, 'notifications', notifId), { read: true });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `notifications/${notifId}`);
    }
  };

  const msSyncInFlightRef = useRef(false);
  const msLastSyncRef = useRef<{ date: string; at: number }>({ date: '', at: 0 });

  const syncMicrosoftCompleted = useCallback(
    async (force = false) => {
      if (!auth.currentUser || !integrations.microsoftConfigured || !profile?.msConnected) {
        return;
      }
      const now = Date.now();
      if (msSyncInFlightRef.current) return;
      if (
        !force &&
        msLastSyncRef.current.date === selectedDate &&
        now - msLastSyncRef.current.at < 2000
      ) {
        return;
      }
      msSyncInFlightRef.current = true;
      msLastSyncRef.current = { date: selectedDate, at: now };
      try {
        await apiFetch<{ synced: boolean; updatedCount: number; deletedCount?: number }>('/api/ms/sync', {
          method: 'POST',
          body: JSON.stringify({ date: selectedDate }),
        });
      } catch {
        // Silent background sync; never disrupts the Matrix UI
      } finally {
        msSyncInFlightRef.current = false;
      }
    },
    [integrations.microsoftConfigured, profile?.msConnected, selectedDate],
  );

  // Sync completed tasks from Microsoft To Do / Windows Clock when opening or returning to the Matrix
  useEffect(() => {
    if (
      !authReady ||
      !uid ||
      activeNav !== 'matrix' ||
      !integrations.microsoftConfigured ||
      !profile?.msConnected
    ) {
      return;
    }

    void syncMicrosoftCompleted(true);

    const handleWindowFocus = () => {
      void syncMicrosoftCompleted(false);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void syncMicrosoftCompleted(false);
      }
    };

    window.addEventListener('focus', handleWindowFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('focus', handleWindowFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [
    authReady,
    uid,
    activeNav,
    integrations.microsoftConfigured,
    profile?.msConnected,
    syncMicrosoftCompleted,
  ]);

  const handleExportMicrosoft = useCallback(async () => {
    setMsExporting(true);
    setMsStatusMessage(null);
    setMsErrorMessage(null);
    try {
      const res = await apiFetch<{
        exportedCount: number;
        updatedCount?: number;
        skippedCount: number;
        totalPending: number;
        listName: string;
      }>('/api/ms/export', {
        method: 'POST',
        body: JSON.stringify({ date: selectedDate }),
      });

      const created = res.exportedCount || 0;
      const updated = res.updatedCount || 0;
      const fmtCount = (n: number) => `${n} ${n === 1 ? 'actividad' : 'actividades'}`;

      if (created === 0 && updated === 0) {
        setMsStatusMessage('No hay actividades pendientes para enviar en este día.');
      } else if (created > 0 && updated > 0) {
        setMsStatusMessage(
          `Listo: se enviaron ${fmtCount(created)} nuevas y se actualizaron ${updated} en "${res.listName}" en Microsoft To Do.`,
        );
      } else if (created > 0) {
        setMsStatusMessage(
          `Listo: se enviaron ${fmtCount(created)} a "${res.listName}" en Microsoft To Do.`,
        );
      } else {
        setMsStatusMessage(
          `Listo: se actualizaron ${fmtCount(updated)} en "${res.listName}" en Microsoft To Do.`,
        );
      }
    } catch (err) {
      setMsErrorMessage(
        err instanceof Error
          ? err.message
          : 'No se pudo exportar a Microsoft To Do. Intenta de nuevo.',
      );
    } finally {
      setMsExporting(false);
    }
  }, [selectedDate]);

  if (!authReady) {
    return (
      <div className="min-h-screen bg-black text-white flex items-center justify-center p-[25px]">
        <div className="flex flex-col items-center gap-[15px]">
          <BrandLogo size={64} />
          <p className="text-[16px] text-white">Cargando Matriz Eisenhower...</p>
        </div>
      </div>
    );
  }

  if (!firebaseUser) {
    return <AuthScreen />;
  }

  const pendingPaymentsCount = isAdmin
    ? payments.filter((p) => p.status === 'pending').length
    : 0;
  const userOwnPayments = payments.filter((p) => p.userId === firebaseUser.uid);

  const navItems: Array<{
    id: NavSection;
    label: string;
    icon: typeof LayoutGrid;
    adminOnly?: boolean;
  }> = [
    { id: 'matrix', label: 'Mi matriz', icon: LayoutGrid },
    { id: 'telegram', label: 'Conectar Telegram', icon: MessageCircle },
    { id: 'microsoft', label: 'Microsoft To Do', icon: CheckSquare },
    { id: 'plans', label: 'Planes', icon: CreditCard },
    ...(isAdmin ? [{ id: 'payments' as NavSection, label: 'Pagos', icon: ShieldCheck, adminOnly: true }] : []),
  ];

  const handleNavSelect = (id: NavSection) => {
    setActiveNav(id);
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen bg-black text-white flex flex-col lg:flex-row">
      {/* Mobile Header */}
      <header className="lg:hidden sticky top-0 z-40 bg-[#141414] border-b-2 border-[#E5172B] px-[15px] py-[10px] flex items-center justify-between gap-[10px]">
        <div className="flex items-center gap-[10px] min-w-0">
          <button
            type="button"
            onClick={() => setMobileMenuOpen((v) => !v)}
            aria-label={mobileMenuOpen ? 'Cerrar menú' : 'Abrir menú'}
            aria-expanded={mobileMenuOpen}
            className="eisenhower-btn-outline px-[10px] flex items-center justify-center shrink-0"
          >
            {mobileMenuOpen ? <X size={22} strokeWidth={2} /> : <Menu size={22} strokeWidth={2} />}
          </button>
          <BrandLogo size={32} />
          <span className="text-[18px] font-bold text-white whitespace-nowrap truncate">
            Matriz Eisenhower
          </span>
        </div>

        {isAdmin && (
          <button
            type="button"
            onClick={() => handleNavSelect('payments')}
            aria-label={`Pagos pendientes por revisar: ${pendingPaymentsCount}`}
            className="relative eisenhower-btn-outline px-[10px] flex items-center justify-center shrink-0"
          >
            <Bell size={20} strokeWidth={2} />
            {pendingPaymentsCount > 0 && (
              <span className="absolute -top-[8px] -right-[8px] min-w-[24px] h-[24px] px-[6px] rounded-[10px] bg-[#E5172B] border-2 border-black text-white text-[13px] font-bold flex items-center justify-center tabular-nums">
                {pendingPaymentsCount}
              </span>
            )}
          </button>
        )}
      </header>

      {/* Mobile Backdrop */}
      {mobileMenuOpen && (
        <div
          onClick={() => setMobileMenuOpen(false)}
          aria-hidden="true"
          className="fixed inset-0 bg-black/75 z-40 lg:hidden"
        />
      )}

      {/* Sidebar */}
      <aside
        aria-label="Navegación principal"
        className={`fixed lg:sticky top-0 left-0 z-50 lg:z-20 h-screen w-[275px] shrink-0 bg-[#141414] border-r-2 border-[#E5172B] p-[20px] flex flex-col justify-between gap-[20px] transition-transform duration-200 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'
        } ${desktopSidebarOpen ? 'lg:translate-x-0 lg:flex' : 'lg:hidden'}`}
      >
        <div className="flex flex-col gap-[20px] min-h-0 flex-1 overflow-y-auto">
          <div className="flex items-center justify-between gap-[10px]">
            <button
              type="button"
              onClick={() => {
                if (window.matchMedia('(min-width: 1024px)').matches) {
                  setDesktopSidebarOpen(false);
                } else {
                  setMobileMenuOpen(false);
                }
              }}
              aria-label="Ocultar barra lateral"
              className="eisenhower-btn-outline px-[10px] flex items-center justify-center shrink-0"
            >
              <Menu size={22} strokeWidth={2} />
            </button>

            {isAdmin && (
              <button
                type="button"
                onClick={() => handleNavSelect('payments')}
                aria-label={`Notificaciones de pagos pendientes: ${pendingPaymentsCount}`}
                className="relative eisenhower-btn-outline px-[10px] flex items-center justify-center shrink-0"
              >
                <Bell size={20} strokeWidth={2} />
                {pendingPaymentsCount > 0 && (
                  <span className="absolute -top-[8px] -right-[8px] min-w-[24px] h-[24px] px-[6px] rounded-[10px] bg-[#E5172B] border-2 border-black text-white text-[13px] font-bold flex items-center justify-center tabular-nums">
                    {pendingPaymentsCount}
                  </span>
                )}
              </button>
            )}
          </div>

          <div className="flex items-center gap-[12px]">
            <BrandLogo size={42} />
            <span className="text-[20px] font-bold leading-tight text-white">
              Matriz Eisenhower
            </span>
          </div>

          <nav className="flex flex-col gap-[12px]">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeNav === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleNavSelect(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`min-h-[44px] w-full px-[15px] py-[10px] rounded-[10px] border-2 flex items-center justify-between gap-[12px] text-[16px] text-white cursor-pointer transition-colors ${
                    isActive
                      ? 'bg-[#E5172B] border-[#E5172B]'
                      : 'bg-black border-[#E5172B]/50 hover:bg-[#9E0F1C] hover:border-[#9E0F1C]'
                  }`}
                >
                  <span className="flex items-center gap-[12px]">
                    <Icon size={20} strokeWidth={2} />
                    <span>{item.label}</span>
                  </span>
                  {item.id === 'payments' && pendingPaymentsCount > 0 && (
                    <span className="px-[8px] py-[2px] rounded-[10px] bg-black border border-white text-[13px] tabular-nums">
                      {pendingPaymentsCount}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Footer account menu trigger (only photo + name; expands upward) */}
        <div className="pt-[16px] border-t-2 border-[#E5172B]/40 shrink-0">
          <UserAvatarMenu
            displayName={profile?.displayName || firebaseUser.displayName || 'Usuario'}
            email={firebaseUser.email || ''}
            photoURL={firebaseUser.photoURL || null}
            tokens={tokens}
            onGoToAccount={() => handleNavSelect('account')}
          />
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Desktop Top Bar when sidebar is hidden (keeps menu icon & admin payment alert always visible without overlapping content) */}
        {!desktopSidebarOpen && (
          <div className="hidden lg:flex sticky top-0 z-30 bg-[#141414] border-b-2 border-[#E5172B] px-[20px] py-[10px] items-center justify-between gap-[15px]">
            <div className="flex items-center gap-[12px]">
              <button
                type="button"
                onClick={() => setDesktopSidebarOpen(true)}
                aria-label="Mostrar barra lateral"
                aria-expanded={false}
                className="eisenhower-btn-outline px-[10px] flex items-center justify-center shrink-0"
              >
                <Menu size={22} strokeWidth={2} />
              </button>
              <BrandLogo size={32} />
              <span className="text-[18px] font-bold text-white whitespace-nowrap">
                Matriz Eisenhower
              </span>
            </div>

            {isAdmin && (
              <button
                type="button"
                onClick={() => handleNavSelect('payments')}
                aria-label={`Pagos pendientes por revisar: ${pendingPaymentsCount}`}
                className="relative eisenhower-btn-outline px-[10px] flex items-center justify-center shrink-0"
              >
                <Bell size={20} strokeWidth={2} />
                {pendingPaymentsCount > 0 && (
                  <span className="absolute -top-[8px] -right-[8px] min-w-[24px] h-[24px] px-[6px] rounded-[10px] bg-[#E5172B] border-2 border-black text-white text-[13px] font-bold flex items-center justify-center tabular-nums">
                    {pendingPaymentsCount}
                  </span>
                )}
              </button>
            )}
          </div>
        )}

        {/* Main Content */}
        <main className="flex-1 min-w-0 p-[20px] lg:p-[35px] pb-[100px]">

        {serverBannerError && (
          <div
            role="alert"
            className="mb-[20px] eisenhower-card p-[20px] flex flex-col gap-[8px]"
          >
            <span className="text-[16px] text-white">{serverBannerError}</span>
          </div>
        )}

        {notifications.length > 0 && (
          <div className="mb-[20px] flex flex-col gap-[12px]">
            {notifications.map((n) => (
              <div
                key={n.id}
                role="status"
                className="eisenhower-card p-[20px] flex flex-col sm:flex-row sm:items-center justify-between gap-[15px]"
              >
                <div className="flex flex-col gap-[4px]">
                  <span className="text-[18px] font-bold text-white">{n.title}</span>
                  <span className="text-[16px] text-white">{n.body}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleDismissNotification(n.id)}
                  className="eisenhower-btn-outline px-[15px] shrink-0"
                >
                  Entendido
                </button>
              </div>
            ))}
          </div>
        )}

        {activeNav === 'matrix' && (
          <MatrixView
            userId={firebaseUser.uid}
            selectedDate={selectedDate}
            onChangeDate={setSelectedDate}
            tasks={tasks}
            tokens={tokens}
            msConfigured={integrations.microsoftConfigured}
            msConnected={Boolean(profile?.msConnected)}
            onExportMicrosoft={handleExportMicrosoft}
            msExporting={msExporting}
            msStatusMessage={msStatusMessage}
            msErrorMessage={msErrorMessage}
            onGoToPlans={() => setActiveNav('plans')}
            onGoToMicrosoft={() => setActiveNav('microsoft')}
          />
        )}

        {activeNav === 'telegram' && (
          <TelegramView
            configured={integrations.telegramConfigured}
            missingSecrets={integrations.telegramMissingSecrets}
            linked={Boolean(profile?.telegramLinked)}
            telegramUsername={profile?.telegramUsername || null}
            webhookUrl={integrations.telegramWebhookUrl}
            isPreviewEnvironment={Boolean(integrations.isPreviewEnvironment)}
            onRefreshMe={refreshMe}
          />
        )}

        {activeNav === 'microsoft' && (
          <MicrosoftTodoView
            configured={integrations.microsoftConfigured}
            missingSecrets={integrations.microsoftMissingSecrets}
            connected={Boolean(profile?.msConnected)}
            msSyncWarning={profile?.msSyncWarning || null}
            isAdmin={isAdmin}
            redirectUri={integrations.msRedirectUri}
            selectedDate={selectedDate}
            onRefreshMe={refreshMe}
            onExportMicrosoft={handleExportMicrosoft}
            exporting={msExporting}
            statusMessage={msStatusMessage}
            errorMessage={msErrorMessage}
          />
        )}

        {activeNav === 'plans' && (
          <PlansView
            tokens={tokens}
            bankDetails={bankDetails}
            bankMissingFields={bankMissingFields}
            userPayments={userOwnPayments}
          />
        )}

        {activeNav === 'account' && (
          <AccountView
            userId={firebaseUser.uid}
            email={firebaseUser.email || ''}
            emailVerified={firebaseUser.emailVerified}
            displayName={profile?.displayName || firebaseUser.displayName || 'Usuario'}
            tokens={tokens}
            telegramLinked={Boolean(profile?.telegramLinked)}
            telegramUsername={profile?.telegramUsername || null}
            msConnected={Boolean(profile?.msConnected)}
            onGoToPlans={() => setActiveNav('plans')}
          />
        )}

        {activeNav === 'payments' && isAdmin && (
          <AdminPaymentsView
            payments={payments}
            feedbackList={feedbackList}
            bankDetails={bankDetails}
            bankMissingFields={bankMissingFields}
          />
        )}
      </main>
      </div>

      {/* Floating Draggable Chat Bubble */}
      <ChatBubble
        selectedDate={selectedDate}
        messages={messages}
        tokens={tokens}
        geminiConfigured={integrations.geminiConfigured}
        msConfigured={integrations.microsoftConfigured}
        msConnected={Boolean(profile?.msConnected)}
        onTokensUpdated={setTokens}
        onGoToPlans={() => setActiveNav('plans')}
        onExportMicrosoft={handleExportMicrosoft}
        onGoToMicrosoft={() => setActiveNav('microsoft')}
      />
    </div>
  );
}
