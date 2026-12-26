import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin.ts';
import {
  TOKEN_CONFIG,
  formatTokenUsageLine,
  type PlanTier,
  type TokenActionKey,
  type TokenSnapshot,
} from '../src/config/tokens.ts';

function computeEffectiveState(data: FirebaseFirestore.DocumentData, nowMs: number): {
  plan: PlanTier;
  isAdmin: boolean;
  premiumUntil: string | null;
  dailyUsed: number;
  dailyResetAt: string | null;
  weeklyUsed: number;
  weeklyResetAt: string | null;
  dailyLimit: number;
  weeklyLimit: number;
} {
  const isAdmin = Boolean(data['isAdmin']);
  let plan: PlanTier = isAdmin ? 'premium' : data['plan'] === 'premium' ? 'premium' : 'free';
  let premiumUntil: string | null =
    typeof data['premiumUntil'] === 'string' && data['premiumUntil'] ? data['premiumUntil'] : null;

  if (!isAdmin && plan === 'premium') {
    const expMs = premiumUntil ? Date.parse(premiumUntil) : NaN;
    if (Number.isNaN(expMs) || expMs <= nowMs) {
      plan = 'free';
      premiumUntil = null;
    }
  }

  const limits = TOKEN_CONFIG.plans[plan];

  let dailyUsed = typeof data['dailyUsed'] === 'number' ? data['dailyUsed'] : 0;
  let dailyResetAt: string | null =
    typeof data['dailyResetAt'] === 'string' && data['dailyResetAt'] ? data['dailyResetAt'] : null;
  if (dailyResetAt) {
    const resetMs = Date.parse(dailyResetAt);
    if (Number.isNaN(resetMs) || resetMs <= nowMs) {
      dailyUsed = 0;
      dailyResetAt = null;
    }
  } else if (dailyUsed > 0) {
    dailyUsed = 0;
  }

  let weeklyUsed = typeof data['weeklyUsed'] === 'number' ? data['weeklyUsed'] : 0;
  let weeklyResetAt: string | null =
    typeof data['weeklyResetAt'] === 'string' && data['weeklyResetAt'] ? data['weeklyResetAt'] : null;
  if (weeklyResetAt) {
    const resetMs = Date.parse(weeklyResetAt);
    if (Number.isNaN(resetMs) || resetMs <= nowMs) {
      weeklyUsed = 0;
      weeklyResetAt = null;
    }
  } else if (weeklyUsed > 0) {
    weeklyUsed = 0;
  }

  return {
    plan,
    isAdmin,
    premiumUntil,
    dailyUsed,
    dailyResetAt,
    weeklyUsed,
    weeklyResetAt,
    dailyLimit: limits.dailyLimit,
    weeklyLimit: limits.weeklyLimit,
  };
}

export function buildTokenSnapshot(data: FirebaseFirestore.DocumentData, nowMs = Date.now()): TokenSnapshot {
  const st = computeEffectiveState(data, nowMs);
  return {
    plan: st.plan,
    isAdmin: st.isAdmin,
    premiumUntil: st.premiumUntil,
    dailyLimit: st.dailyLimit,
    dailyUsed: st.dailyUsed,
    dailyRemaining: Math.max(0, st.dailyLimit - st.dailyUsed),
    dailyResetAt: st.dailyResetAt,
    weeklyLimit: st.weeklyLimit,
    weeklyUsed: st.weeklyUsed,
    weeklyRemaining: Math.max(0, st.weeklyLimit - st.weeklyUsed),
    weeklyResetAt: st.weeklyResetAt,
  };
}

export async function getTokenSnapshot(uid: string): Promise<TokenSnapshot> {
  const snap = await adminDb.collection('users').doc(uid).get();
  if (!snap.exists) {
    throw new Error('Perfil de usuario no encontrado.');
  }
  return buildTokenSnapshot(snap.data() || {});
}

export interface TokenCheckResult {
  allowed: boolean;
  cost: number;
  snapshot: TokenSnapshot;
  reason?: string;
  nextResetAt?: string | null;
}

export async function checkTokensBeforeAction(
  uid: string,
  action: TokenActionKey,
): Promise<TokenCheckResult> {
  const snapshot = await getTokenSnapshot(uid);
  const cost = TOKEN_CONFIG.costs[action];
  if (cost === 0) {
    return { allowed: true, cost: 0, snapshot };
  }

  if (snapshot.weeklyRemaining < cost) {
    return {
      allowed: false,
      cost,
      snapshot,
      reason: 'Alcanzaste tu límite semanal de tokens.',
      nextResetAt: snapshot.weeklyResetAt,
    };
  }
  if (snapshot.dailyRemaining < cost) {
    return {
      allowed: false,
      cost,
      snapshot,
      reason: 'Alcanzaste tu límite diario de tokens.',
      nextResetAt: snapshot.dailyResetAt,
    };
  }

  return { allowed: true, cost, snapshot };
}

export async function deductTokensAfterSuccess(
  uid: string,
  action: TokenActionKey,
): Promise<{ snapshot: TokenSnapshot; usageLine: string }> {
  const cost = TOKEN_CONFIG.costs[action];
  const userRef = adminDb.collection('users').doc(uid);

  const snapshot = await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    if (!snap.exists) {
      throw new Error('Usuario no encontrado.');
    }
    const nowMs = Date.now();
    const st = computeEffectiveState(snap.data() || {}, nowMs);

    if (cost === 0) {
      return {
        plan: st.plan,
        isAdmin: st.isAdmin,
        premiumUntil: st.premiumUntil,
        dailyLimit: st.dailyLimit,
        dailyUsed: st.dailyUsed,
        dailyRemaining: Math.max(0, st.dailyLimit - st.dailyUsed),
        dailyResetAt: st.dailyResetAt,
        weeklyLimit: st.weeklyLimit,
        weeklyUsed: st.weeklyUsed,
        weeklyRemaining: Math.max(0, st.weeklyLimit - st.weeklyUsed),
        weeklyResetAt: st.weeklyResetAt,
      };
    }

    const nextDailyUsed = st.dailyUsed + cost;
    const nextWeeklyUsed = st.weeklyUsed + cost;
    const nextDailyResetAt =
      st.dailyResetAt || new Date(nowMs + TOKEN_CONFIG.windows.dailyMs).toISOString();
    const nextWeeklyResetAt =
      st.weeklyResetAt || new Date(nowMs + TOKEN_CONFIG.windows.weeklyMs).toISOString();

    tx.update(userRef, {
      plan: st.plan,
      premiumUntil: st.premiumUntil,
      dailyUsed: nextDailyUsed,
      dailyResetAt: nextDailyResetAt,
      weeklyUsed: nextWeeklyUsed,
      weeklyResetAt: nextWeeklyResetAt,
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {
      plan: st.plan,
      isAdmin: st.isAdmin,
      premiumUntil: st.premiumUntil,
      dailyLimit: st.dailyLimit,
      dailyUsed: nextDailyUsed,
      dailyRemaining: Math.max(0, st.dailyLimit - nextDailyUsed),
      dailyResetAt: nextDailyResetAt,
      weeklyLimit: st.weeklyLimit,
      weeklyUsed: nextWeeklyUsed,
      weeklyRemaining: Math.max(0, st.weeklyLimit - nextWeeklyUsed),
      weeklyResetAt: nextWeeklyResetAt,
    };
  });

  const usageLine = formatTokenUsageLine(action, snapshot);
  return { snapshot, usageLine };
}
