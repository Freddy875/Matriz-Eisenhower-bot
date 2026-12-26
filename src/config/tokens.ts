export type PlanTier = 'free' | 'premium';

export type TokenActionKey =
  | 'text'
  | 'audio'
  | 'image'
  | 'rewrite'
  | 'listen_app'
  | 'listen_telegram';

export type QuadrantKey = 'q1' | 'q2' | 'q3' | 'q4';

export const QUADRANT_ORDER: QuadrantKey[] = ['q1', 'q2', 'q3', 'q4'];

export const QUADRANT_META: Record<
  QuadrantKey,
  {
    key: QuadrantKey;
    title: string;
    shortTitle: string;
    subtitle: string;
    order: number;
  }
> = {
  q1: {
    key: 'q1',
    title: 'Urgente e importante',
    shortTitle: 'Urgente e importante',
    subtitle: 'Hazlo hoy primero',
    order: 1,
  },
  q2: {
    key: 'q2',
    title: 'No urgente pero importante',
    shortTitle: 'No urgente pero importante',
    subtitle: 'Planéalo con tiempo',
    order: 2,
  },
  q3: {
    key: 'q3',
    title: 'Urgente, no importante',
    shortTitle: 'Urgente, no importante',
    subtitle: 'Delega o resuelve rápido',
    order: 3,
  },
  q4: {
    key: 'q4',
    title: 'No urgente y no importante',
    shortTitle: 'No urgente y no importante',
    subtitle: 'Elimina o deja para después',
    order: 4,
  },
};

export const TOKEN_CONFIG = {
  plans: {
    free: {
      id: 'free' as PlanTier,
      name: 'Gratis',
      dailyLimit: 10,
      weeklyLimit: 40,
      priceMxn: 0,
      durationDays: 0,
    },
    premium: {
      id: 'premium' as PlanTier,
      name: 'Premium',
      dailyLimit: 40,
      weeklyLimit: 200,
      priceMxn: 89,
      durationDays: 30,
      highlightText: '4 veces más al día y 5 veces más a la semana',
    },
  },
  windows: {
    dailyMs: 24 * 60 * 60 * 1000,
    weeklyMs: 7 * 24 * 60 * 60 * 1000,
  },
  costs: {
    text: 1,
    audio: 2,
    image: 2,
    rewrite: 1,
    listen_app: 0,
    listen_telegram: 1,
  } as Record<TokenActionKey, number>,
  actionLabels: {
    text: 'Texto',
    audio: 'Audio',
    image: 'Imagen',
    rewrite: 'Volver a escribir',
    listen_app: 'Escuchar',
    listen_telegram: 'Escuchar',
  } as Record<TokenActionKey, string>,
  payment: {
    priceMxn: 89,
    durationDays: 30,
    defaultConcept: 'Matriz Eisenhower',
    maxProofBytes: 700 * 1024,
  },
  telegram: {
    linkCodeTtlMs: 10 * 60 * 1000,
    inviteEveryNReplies: 5,
  },
} as const;

export interface TokenSnapshot {
  plan: PlanTier;
  isAdmin: boolean;
  premiumUntil: string | null;
  dailyLimit: number;
  dailyUsed: number;
  dailyRemaining: number;
  dailyResetAt: string | null;
  weeklyLimit: number;
  weeklyUsed: number;
  weeklyRemaining: number;
  weeklyResetAt: string | null;
}

export function formatTokenUsageLine(
  action: TokenActionKey,
  snapshot: TokenSnapshot,
): string {
  const cost = TOKEN_CONFIG.costs[action];
  const label = TOKEN_CONFIG.actionLabels[action];
  const tokenWord = cost === 1 ? 'token' : 'tokens';
  const versionName =
    snapshot.plan === 'premium' || snapshot.isAdmin
      ? TOKEN_CONFIG.plans.premium.name
      : TOKEN_CONFIG.plans.free.name;

  const remainingPart =
    snapshot.weeklyRemaining < snapshot.dailyRemaining
      ? `Te quedan ${snapshot.weeklyRemaining} esta semana.`
      : `Te quedan ${snapshot.dailyRemaining} de ${snapshot.dailyLimit} hoy.`;

  return `${label}: ${cost} ${tokenWord}. Versión ${versionName}. ${remainingPart}`;
}

export function formatTelegramTokenUsageLine(
  action: TokenActionKey,
  snapshot: TokenSnapshot,
): string {
  const cost = TOKEN_CONFIG.costs[action];
  const tokenWord = cost === 1 ? 'token' : 'tokens';
  const actionEmojiMap: Record<TokenActionKey, string> = {
    text: '✍️',
    audio: '🎙️',
    image: '🖼️',
    rewrite: '🔄',
    listen_app: '🔊',
    listen_telegram: '🔊',
  };
  const actionEmoji = actionEmojiMap[action] || '✍️';
  const planBadge =
    snapshot.plan === 'premium' || snapshot.isAdmin ? '⭐ Premium' : '🆓 Gratis';

  const remainingPart =
    snapshot.weeklyRemaining < snapshot.dailyRemaining
      ? `quedan ${snapshot.weeklyRemaining} de ${snapshot.weeklyLimit} esta semana`
      : `quedan ${snapshot.dailyRemaining} de ${snapshot.dailyLimit} hoy`;

  return `${actionEmoji} ${cost} ${tokenWord} · ${planBadge} · ${remainingPart}`;
}
