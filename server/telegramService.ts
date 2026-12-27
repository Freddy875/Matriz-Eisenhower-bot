import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin.ts';
import { checkTokensBeforeAction, deductTokensAfterSuccess } from './tokensService.ts';
import {
  classifyActivities,
  convertWavToOggOpus,
  formatClassifiedSummaryText,
  generateSpeechWav,
  type ClassifiedActivity,
} from './geminiService.ts';
import {
  deleteTaskEverywhere,
  exportTasksToMicrosoftToDo,
  getAppUrl,
  isMicrosoftConfigured,
  isMicrosoftNotConnectedError,
  syncChangesFromMicrosoft,
  syncSingleTaskCompletionToMicrosoft,
  syncSingleTaskToMicrosoft,
} from './microsoftService.ts';
import { registerTelegramSilentRefreshHandler } from './telegramSilentSync.ts';
import { getBankDetailsFromSecrets } from './bankService.ts';
import {
  QUADRANT_ORDER,
  TOKEN_CONFIG,
  formatTelegramTokenUsageLine,
  type QuadrantKey,
  type TokenSnapshot,
} from '../src/config/tokens.ts';
import {
  buildInlineSaveResults,
  canUseInlineSwitchForText,
  stripLeadingBotMention,
} from './telegramEditUtils.ts';

export const DEFAULT_TELEGRAM_BOT_USERNAME = 'MatrizEisenhower_bot';

let cachedBotUsername: string | null = null;

interface FailedAttemptState {
  count: number;
  resetAt: number;
}

const failedCodeAttempts = new Map<string, FailedAttemptState>();
const MAX_CODE_ATTEMPTS = 5;
const CODE_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;

export function isTelegramConfigured(): boolean {
  return Boolean(
    process.env['TELEGRAM_BOT_TOKEN']?.trim() && process.env['TELEGRAM_WEBHOOK_SECRET']?.trim(),
  );
}

export function getTelegramMissingSecrets(): string[] {
  const missing: string[] = [];
  if (!process.env['TELEGRAM_BOT_TOKEN']?.trim()) missing.push('TELEGRAM_BOT_TOKEN');
  if (!process.env['TELEGRAM_WEBHOOK_SECRET']?.trim()) missing.push('TELEGRAM_WEBHOOK_SECRET');
  return missing;
}

export function getEffectiveTelegramWebhookSecret(): string | null {
  const raw = process.env['TELEGRAM_WEBHOOK_SECRET']?.trim();
  if (!raw) return null;
  if (/^[A-Za-z0-9_-]{1,256}$/.test(raw)) {
    return raw;
  }
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function verifyTelegramWebhookSecret(headerValue: string | undefined): boolean {
  const expected = getEffectiveTelegramWebhookSecret();
  if (!expected || !headerValue) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(headerValue, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function isPreviewProxyEnvironment(): boolean {
  const appUrl = getAppUrl();
  return appUrl.includes('ais-dev-') || appUrl.startsWith('http://localhost');
}

interface TelegramWebhookInfo {
  url?: string;
  has_custom_certificate?: boolean;
  pending_update_count?: number;
  last_error_date?: number;
  last_error_message?: string;
  allowed_updates?: string[];
}

const tgRuntimeState = ((globalThis as unknown as {
  __tgRuntimeState?: {
    mode: 'unconfigured' | 'webhook' | 'preview_readonly';
    webhookUrl: string | null;
    lastError: string | null;
  };
}).__tgRuntimeState ??= {
  mode: 'unconfigured',
  webhookUrl: null,
  lastError: null,
});

export function getTelegramTransportStatus() {
  return {
    configured: isTelegramConfigured(),
    mode: tgRuntimeState.mode,
    webhookUrl: tgRuntimeState.webhookUrl,
    lastError: tgRuntimeState.lastError,
  };
}

async function telegramApi<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
  const token = process.env['TELEGRAM_BOT_TOKEN']?.trim();
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN no configurado.');
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await resp.json()) as { ok: boolean; result?: T; description?: string };
  if (!data.ok) {
    throw new Error(data.description || `Telegram API error en ${method}`);
  }
  return data.result as T;
}

async function registerBotCommands(): Promise<void> {
  await telegramApi('setMyCommands', {
    commands: [
      { command: 'start', description: 'Iniciar o vincular cuenta' },
      { command: 'tareas', description: 'Ver y marcar tus actividades de hoy' },
      { command: 'editar', description: 'Cambiar texto o eliminar actividades de hoy' },
      { command: 'hoy', description: 'Ver tu matriz de hoy' },
      { command: 'premium', description: 'Ver datos para pasar a Plan Premium' },
      { command: 'ayuda', description: 'Ver qué hace cada botón y comando' },
    ],
  }).catch(() => {});
}

export async function ensureTelegramWebhookConfigured(): Promise<{
  ok: boolean;
  mode: 'webhook' | 'preview_readonly' | 'unconfigured';
  webhookUrl: string;
  error?: string;
}> {
  const appUrl = getAppUrl();
  const webhookUrl = `${appUrl}/api/telegram/webhook`;
  const secretToken = getEffectiveTelegramWebhookSecret();

  if (!isTelegramConfigured() || !secretToken) {
    tgRuntimeState.mode = 'unconfigured';
    tgRuntimeState.webhookUrl = null;
    return {
      ok: false,
      mode: 'unconfigured',
      webhookUrl,
      error: 'Falta configurar TELEGRAM_BOT_TOKEN o TELEGRAM_WEBHOOK_SECRET.',
    };
  }

  // Preview NEVER changes or deletes the webhook (read-only check only).
  if (isPreviewProxyEnvironment()) {
    try {
      const info = await telegramApi<TelegramWebhookInfo>('getWebhookInfo', {});
      tgRuntimeState.mode = 'preview_readonly';
      tgRuntimeState.webhookUrl = info.url || null;
      tgRuntimeState.lastError = null;
      return { ok: true, mode: 'preview_readonly', webhookUrl: info.url || webhookUrl };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'No se pudo consultar el estado del webhook.';
      tgRuntimeState.mode = 'preview_readonly';
      tgRuntimeState.lastError = msg;
      return { ok: false, mode: 'preview_readonly', webhookUrl, error: msg };
    }
  }

  if (!webhookUrl.startsWith('https://')) {
    return {
      ok: false,
      mode: 'unconfigured',
      webhookUrl,
      error: 'APP_URL debe ser HTTPS para registrar el webhook de Telegram.',
    };
  }

  // Published server: verify webhook points to APP_URL/api/telegram/webhook and fix if needed.
  try {
    const info = await telegramApi<TelegramWebhookInfo>('getWebhookInfo', {});
    const currentUrl = (info.url || '').trim();
    const currentAllowed = Array.isArray(info.allowed_updates) ? info.allowed_updates : [];
    const needsInlineQueryUpdate = !currentAllowed.includes('inline_query');
    if (currentUrl !== webhookUrl || needsInlineQueryUpdate || Boolean(info.last_error_message)) {
      await telegramApi('setWebhook', {
        url: webhookUrl,
        secret_token: secretToken,
        allowed_updates: ['message', 'callback_query', 'inline_query'],
      });
    }
    await registerBotCommands();
    tgRuntimeState.mode = 'webhook';
    tgRuntimeState.webhookUrl = webhookUrl;
    tgRuntimeState.lastError = null;
    return { ok: true, mode: 'webhook', webhookUrl };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'No se pudo registrar el webhook de Telegram.';
    tgRuntimeState.lastError = msg;
    console.error('Telegram setWebhook error:', msg);
    return { ok: false, mode: 'webhook', webhookUrl, error: msg };
  }
}

async function sendTelegramVoiceOrAudio(
  chatId: number | string,
  audioBuffer: Buffer,
  isOggVoice: boolean,
  caption?: string,
): Promise<void> {
  const token = process.env['TELEGRAM_BOT_TOKEN']?.trim();
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN no configurado.');

  const form = new FormData();
  form.append('chat_id', String(chatId));
  const blob = new Blob([new Uint8Array(audioBuffer)], {
    type: isOggVoice ? 'audio/ogg' : 'audio/wav',
  });
  form.append(isOggVoice ? 'voice' : 'audio', blob, isOggVoice ? 'respuesta.ogg' : 'respuesta.wav');
  if (caption) {
    form.append('caption', caption.slice(0, 1024));
  }

  const endpoint = isOggVoice ? 'sendVoice' : 'sendAudio';
  const resp = await fetch(`https://api.telegram.org/bot${token}/${endpoint}`, {
    method: 'POST',
    body: form,
  });
  const data = (await resp.json()) as { ok: boolean; description?: string };
  if (!data.ok) {
    throw new Error(data.description || `Error al enviar audio por Telegram (${endpoint})`);
  }
}

export async function getTelegramBotUsername(): Promise<string> {
  if (cachedBotUsername) return cachedBotUsername;
  try {
    const me = await telegramApi<{ username?: string }>('getMe', {});
    if (me?.username) {
      cachedBotUsername = me.username;
      return cachedBotUsername;
    }
  } catch {
    // Fallback to configured brand bot username
  }
  return DEFAULT_TELEGRAM_BOT_USERNAME;
}

function isGuessable8DigitCode(code: string): boolean {
  if (new Set(code.split('')).size < 5) return true;
  if (/(\d)\1{2}/.test(code)) return true;
  // Reject 4+ consecutive ascending or descending digits
  let asc = 1;
  let desc = 1;
  for (let i = 1; i < code.length; i++) {
    const diff = code.charCodeAt(i) - code.charCodeAt(i - 1);
    asc = diff === 1 ? asc + 1 : 1;
    desc = diff === -1 ? desc + 1 : 1;
    if (asc >= 4 || desc >= 4) return true;
  }
  return false;
}

async function generateHardToGuess8DigitCode(): Promise<string> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const num = crypto.randomInt(10_000_000, 100_000_000);
    const candidate = String(num);
    if (isGuessable8DigitCode(candidate)) continue;
    const existing = await adminDb.collection('telegramLinks').doc(candidate).get();
    if (!existing.exists) {
      return candidate;
    }
  }
  return String(crypto.randomInt(10_000_000, 100_000_000));
}

export async function generateTelegramLinkCode(userId: string): Promise<{
  code: string;
  url: string;
  botUsername: string;
  expiresAt: string;
  webhookSynced: boolean;
}> {
  if (!isTelegramConfigured()) {
    throw new Error('Falta configurar Telegram en el servidor.');
  }

  const [botUsername, webhookStatus] = await Promise.all([
    getTelegramBotUsername(),
    ensureTelegramWebhookConfigured(),
  ]);

  // Invalidate any previous unused codes for this user when generating a new one
  const prevSnap = await adminDb
    .collection('telegramLinks')
    .where('userId', '==', userId)
    .where('used', '==', false)
    .limit(20)
    .get();
  if (!prevSnap.empty) {
    const invalidateBatch = adminDb.batch();
    prevSnap.docs.forEach((docSnap) =>
      invalidateBatch.update(docSnap.ref, { used: true, invalidatedAt: FieldValue.serverTimestamp() }),
    );
    await invalidateBatch.commit();
  }

  const code = await generateHardToGuess8DigitCode();
  const expiresAtMs = Date.now() + TOKEN_CONFIG.telegram.linkCodeTtlMs;
  const expiresAt = new Date(expiresAtMs).toISOString();

  await adminDb.collection('telegramLinks').doc(code).set({
    code,
    userId,
    used: false,
    expiresAt: expiresAtMs,
    createdAt: FieldValue.serverTimestamp(),
  });

  return {
    code,
    url: `https://t.me/${botUsername}?start=${code}`,
    botUsername,
    expiresAt,
    webhookSynced: webhookStatus.ok,
  };
}

export async function unlinkTelegramAccount(userId: string): Promise<void> {
  const chatsSnap = await adminDb
    .collection('telegramChats')
    .where('userId', '==', userId)
    .get();
  const batch = adminDb.batch();
  chatsSnap.docs.forEach((docSnap) => batch.delete(docSnap.ref));
  batch.update(adminDb.collection('users').doc(userId), {
    telegramLinked: false,
    telegramUsername: null,
    updatedAt: FieldValue.serverTimestamp(),
  });
  await batch.commit();
}

export async function notifyUserTelegram(userId: string, message: string): Promise<void> {
  if (!process.env['TELEGRAM_BOT_TOKEN']?.trim()) return;
  try {
    const chatsSnap = await adminDb
      .collection('telegramChats')
      .where('userId', '==', userId)
      .limit(5)
      .get();
    for (const docSnap of chatsSnap.docs) {
      const chatId = docSnap.id;
      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: message,
      });
    }
  } catch (err) {
    console.error('Telegram notification error:', err);
  }
}

async function downloadTelegramFile(fileId: string): Promise<{ buffer: Buffer; filePath: string }> {
  const token = process.env['TELEGRAM_BOT_TOKEN']?.trim();
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN no configurado.');
  const fileMeta = await telegramApi<{ file_path?: string }>('getFile', { file_id: fileId });
  if (!fileMeta?.file_path) {
    throw new Error('No se pudo obtener el archivo de Telegram.');
  }
  const fileResp = await fetch(`https://api.telegram.org/file/bot${token}/${fileMeta.file_path}`);
  if (!fileResp.ok) {
    throw new Error('Error al descargar archivo de Telegram.');
  }
  const arrBuf = await fileResp.arrayBuffer();
  return { buffer: Buffer.from(arrBuf), filePath: fileMeta.file_path };
}

function getTodayMexicoDate(): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Mexico_City',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(new Date());
}

interface TelegramInlineButton {
  text: string;
  callback_data?: string;
  url?: string;
  copy_text?: { text: string };
  switch_inline_query_current_chat?: string;
}

function makeOpenAppButton(
  text: string,
  section?: 'matrix' | 'microsoft' | 'plans',
): TelegramInlineButton {
  const baseUrl = getAppUrl();
  const fullUrl = section && section !== 'matrix' ? `${baseUrl}/?section=${section}` : baseUrl;
  return { text, url: fullUrl };
}

const TELEGRAM_QUADRANT_LABEL: Record<QuadrantKey, string> = {
  q1: '🔴 Urgente e importante',
  q2: '🟡 No urgente pero importante',
  q3: '🟠 Urgente, no importante',
  q4: '⚪ No urgente y no importante',
};

const TELEGRAM_QUADRANT_COLOR: Record<QuadrantKey, string> = {
  q1: '🔴',
  q2: '🟡',
  q3: '🟠',
  q4: '⚪',
};

const TASKS_PER_PAGE = 8;
const EDIT_TASKS_PER_PAGE = 10;

const TELEGRAM_EMOJI_LEGEND = [
  'Botones en cada respuesta:',
  '👍 Me gusta · 👎 No me gusta · 🔊 Escuchar',
  '🔄 Volver a escribir · 📋 Copiar · ↩️ Deshacer',
].join('\n');

function escapeTelegramHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function truncateTaskButtonTitle(rawTitle: string, maxLen = 36): string {
  const clean = rawTitle.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function getCreatedAtMillis(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'object' && 'toMillis' in val && typeof (val as { toMillis?: unknown }).toMillis === 'function') {
    return (val as { toMillis: () => number }).toMillis();
  }
  if (typeof val === 'object' && 'seconds' in val) {
    return Number((val as { seconds: number }).seconds) * 1000;
  }
  return 0;
}

interface OrderedTaskItem {
  id: string;
  title: string;
  quadrant: QuadrantKey;
  completed: boolean;
  msTaskId: string;
  sortOrder: number | null;
  createdAtMs: number;
}

function compareOrderedTasks(
  a: { quadrant: QuadrantKey; sortOrder: number | null; createdAtMs: number; id: string },
  b: { quadrant: QuadrantKey; sortOrder: number | null; createdAtMs: number; id: string },
): number {
  const qDiff = QUADRANT_ORDER.indexOf(a.quadrant) - QUADRANT_ORDER.indexOf(b.quadrant);
  if (qDiff !== 0) return qDiff;
  const aHas = typeof a.sortOrder === 'number' && Number.isFinite(a.sortOrder);
  const bHas = typeof b.sortOrder === 'number' && Number.isFinite(b.sortOrder);
  if (aHas && bHas) {
    if (a.sortOrder! !== b.sortOrder!) return a.sortOrder! - b.sortOrder!;
  } else if (aHas !== bHas) {
    return aHas ? -1 : 1;
  }
  if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
  return a.id.localeCompare(b.id);
}

async function getOrderedTasksForDate(userId: string, date: string): Promise<OrderedTaskItem[]> {
  const snap = await adminDb
    .collection('tasks')
    .where('userId', '==', userId)
    .where('date', '==', date)
    .get();

  const items: OrderedTaskItem[] = snap.docs.map((d) => {
    const data = d.data();
    const rawQ = String(data['quadrant'] || 'q4') as QuadrantKey;
    const quadrant: QuadrantKey = QUADRANT_ORDER.includes(rawQ) ? rawQ : 'q4';
    const rawOrder = data['sortOrder'];
    return {
      id: d.id,
      title: String(data['title'] || ''),
      quadrant,
      completed: Boolean(data['completed']),
      msTaskId: String(data['msTaskId'] || ''),
      sortOrder: typeof rawOrder === 'number' && Number.isFinite(rawOrder) ? rawOrder : null,
      createdAtMs: getCreatedAtMillis(data['createdAt']),
    };
  });

  items.sort(compareOrderedTasks);

  return items;
}

async function clearPendingEditState(
  chatRef: FirebaseFirestore.DocumentReference,
): Promise<void> {
  await chatRef
    .update({
      awaitingEditTaskId: null,
      awaitingEditChecklistMsgId: null,
      awaitingEditChecklistPage: null,
      awaitingEditPromptMsgId: null,
      updatedAt: FieldValue.serverTimestamp(),
    })
    .catch(() => {});
}

async function buildTasksChecklistView(
  userId: string,
  date: string,
  requestedPage: number,
): Promise<{
  text: string;
  safePage: number;
  reply_markup: { inline_keyboard: TelegramInlineButton[][] };
}> {
  const tasks = await getOrderedTasksForDate(userId, date);
  const total = tasks.length;

  if (total === 0) {
    return {
      text: '📭 Aún no tienes actividades. Escríbelas o mándame un audio',
      safePage: 0,
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🔄 Actualizar', callback_data: 'tl:rf:0' },
            { text: '✖️ Cerrar', callback_data: 'tl:close' },
          ],
        ],
      },
    };
  }

  const completedCount = tasks.filter((t) => t.completed).length;
  const totalPages = Math.max(1, Math.ceil(total / TASKS_PER_PAGE));
  const safePage = Math.max(0, Math.min(Number.isFinite(requestedPage) ? requestedPage : 0, totalPages - 1));
  const startIdx = safePage * TASKS_PER_PAGE;
  const pageTasks = tasks.slice(startIdx, startIdx + TASKS_PER_PAGE);

  const lines: string[] = [`📅 Hoy: ${completedCount} de ${total} completadas`];
  if (completedCount === total) {
    lines.push('🎉 ¡Terminaste tus actividades de hoy!');
  }
  if (totalPages > 1) {
    lines.push(`Página ${safePage + 1} de ${totalPages}`);
  }

  const rows: TelegramInlineButton[][] = [];
  for (const task of pageTasks) {
    rows.push([
      {
        text: `${task.completed ? '✅' : '⬜'} ${TELEGRAM_QUADRANT_COLOR[task.quadrant]} ${truncateTaskButtonTitle(task.title)}`,
        callback_data: `tl:tg:${safePage}:${task.id}`,
      },
    ]);
  }

  if (totalPages > 1) {
    const navRow: TelegramInlineButton[] = [];
    if (safePage > 0) {
      navRow.push({ text: '⬅️', callback_data: `tl:pg:${safePage - 1}` });
    }
    navRow.push({ text: `${safePage + 1}/${totalPages}`, callback_data: 'tl:noop' });
    if (safePage < totalPages - 1) {
      navRow.push({ text: '➡️', callback_data: `tl:pg:${safePage + 1}` });
    }
    rows.push(navRow);
  }

  rows.push([{ text: '✏️ Editar tareas', callback_data: 'te:open' }]);
  rows.push([
    { text: '🔄 Actualizar', callback_data: `tl:rf:${safePage}` },
    { text: '✖️ Cerrar', callback_data: 'tl:close' },
  ]);

  return {
    text: lines.join('\n'),
    safePage,
    reply_markup: { inline_keyboard: rows },
  };
}

async function buildEditTasksListView(
  userId: string,
  date: string,
  requestedPage: number,
): Promise<{
  text: string;
  safePage: number;
  reply_markup: { inline_keyboard: TelegramInlineButton[][] };
}> {
  const tasks = await getOrderedTasksForDate(userId, date);
  const total = tasks.length;

  if (total === 0) {
    return {
      text: '📭 Aún no tienes actividades para editar.',
      safePage: 0,
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🔄 Actualizar', callback_data: 'te:rf:0' },
            { text: '✖️ Cerrar', callback_data: 'te:close' },
          ],
        ],
      },
    };
  }

  const totalPages = Math.max(1, Math.ceil(total / EDIT_TASKS_PER_PAGE));
  const safePage = Math.max(0, Math.min(Number.isFinite(requestedPage) ? requestedPage : 0, totalPages - 1));
  const startIdx = safePage * EDIT_TASKS_PER_PAGE;
  const pageTasks = tasks.slice(startIdx, startIdx + EDIT_TASKS_PER_PAGE);

  const lines: string[] = ['✏️ Elige el número de la tarea que quieres cambiar o eliminar:'];
  if (totalPages > 1) {
    lines.push(`Página ${safePage + 1} de ${totalPages}`);
  }
  lines.push('');

  const numberButtons: TelegramInlineButton[] = [];
  pageTasks.forEach((task, idx) => {
    const num = startIdx + idx + 1;
    const statusEmoji = task.completed ? '✅' : '⬜';
    lines.push(`${num}. ${statusEmoji} ${TELEGRAM_QUADRANT_COLOR[task.quadrant]} ${task.title}`);
    numberButtons.push({
      text: String(num),
      callback_data: `te:pk:${safePage}:${task.id}`,
    });
  });

  // Safety cap in case user has many maximum-length titles on one page
  const fullText = lines.join('\n');
  const messageText = fullText.length > 4000 ? `${fullText.slice(0, 3995)}…` : fullText;

  const rows: TelegramInlineButton[][] = [];
  for (let i = 0; i < numberButtons.length; i += 5) {
    rows.push(numberButtons.slice(i, i + 5));
  }

  if (totalPages > 1) {
    const navRow: TelegramInlineButton[] = [];
    if (safePage > 0) {
      navRow.push({ text: '⬅️', callback_data: `te:pg:${safePage - 1}` });
    }
    navRow.push({ text: `${safePage + 1}/${totalPages}`, callback_data: 'te:noop' });
    if (safePage < totalPages - 1) {
      navRow.push({ text: '➡️', callback_data: `te:pg:${safePage + 1}` });
    }
    rows.push(navRow);
  }

  rows.push([
    { text: '🔄 Actualizar', callback_data: `te:rf:${safePage}` },
    { text: '✖️ Cerrar', callback_data: 'te:close' },
  ]);

  return {
    text: messageText,
    safePage,
    reply_markup: { inline_keyboard: rows },
  };
}

function buildEditTaskDetailView(
  task: { id: string; title: string; quadrant: QuadrantKey; completed: boolean },
  page: number,
): {
  text: string;
  reply_markup: { inline_keyboard: TelegramInlineButton[][] };
} {
  const statusLabel = task.completed ? '✅ Hecha' : '⬜ Pendiente';
  const text = `${TELEGRAM_QUADRANT_COLOR[task.quadrant]} ${statusLabel}\n\n${task.title}`;
  const changeTextButton: TelegramInlineButton = canUseInlineSwitchForText(task.title)
    ? {
        text: '✏️ Cambiar texto',
        switch_inline_query_current_chat: task.title.replace(/\s+/g, ' ').trim(),
      }
    : {
        text: '✏️ Cambiar texto',
        callback_data: `te:tx:${page}:${task.id}`,
      };

  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [changeTextButton],
        [
          { text: '🗑️ Eliminar', callback_data: `te:da:${page}:${task.id}` },
          { text: '↩️ Regresar', callback_data: `te:bk:${page}` },
        ],
      ],
    },
  };
}

function buildEditDeleteConfirmView(
  task: { id: string; title: string; quadrant: QuadrantKey },
  page: number,
): {
  text: string;
  reply_markup: { inline_keyboard: TelegramInlineButton[][] };
} {
  return {
    text: `🗑️ ¿Eliminar esta tarea?\n\n${TELEGRAM_QUADRANT_COLOR[task.quadrant]} ${task.title}`,
    reply_markup: {
      inline_keyboard: [
        [
          { text: '🗑️ Sí, eliminar', callback_data: `te:dl:${page}:${task.id}` },
          { text: '↩️ Regresar', callback_data: `te:pk:${page}:${task.id}` },
        ],
      ],
    },
  };
}

async function buildHoyMessagePayload(userId: string, date: string) {
  const summary = await getTodayTasksSummary(userId, date);
  return {
    text: `📅 Matriz de hoy (${date})\n\n${summary}`,
    reply_markup: {
      inline_keyboard: [
        [{ text: '✅ Mis tareas', callback_data: 'tl:open' }],
        [{ text: 'Enviar a Microsoft To Do', callback_data: `ms:export:${date}` }],
        [makeOpenAppButton('Abrir Matriz Eisenhower', 'matrix')],
      ],
    },
  };
}

async function sendTasksChecklistMessage(
  chatId: number | string,
  userId: string,
  date: string,
): Promise<void> {
  await syncChangesFromMicrosoft(userId, date).catch(() => {});
  const view = await buildTasksChecklistView(userId, date, 0);
  const sent = await telegramApi<{ message_id?: number }>('sendMessage', {
    chat_id: chatId,
    text: view.text,
    reply_markup: view.reply_markup,
  });
  if (sent?.message_id) {
    await adminDb.collection('telegramChats').doc(String(chatId)).update({
      lastChecklistMsgId: sent.message_id,
      lastChecklistDate: date,
      lastChecklistPage: view.safePage,
      updatedAt: FieldValue.serverTimestamp(),
    }).catch(() => {});
  }
}

async function editTasksChecklistMessage(
  chatId: number | string,
  messageId: number,
  userId: string,
  date: string,
  page: number,
): Promise<void> {
  const view = await buildTasksChecklistView(userId, date, page);
  try {
    await telegramApi('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: view.text,
      reply_markup: view.reply_markup,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (!msg.toLowerCase().includes('message is not modified')) {
      throw err;
    }
  }
  await adminDb.collection('telegramChats').doc(String(chatId)).update({
    lastChecklistMsgId: messageId,
    lastChecklistDate: date,
    lastChecklistPage: view.safePage,
    updatedAt: FieldValue.serverTimestamp(),
  }).catch(() => {});
}

async function sendEditTasksListMessage(
  chatId: number | string,
  userId: string,
  date: string,
): Promise<void> {
  await syncChangesFromMicrosoft(userId, date).catch(() => {});
  const view = await buildEditTasksListView(userId, date, 0);
  const sent = await telegramApi<{ message_id?: number }>('sendMessage', {
    chat_id: chatId,
    text: view.text,
    reply_markup: view.reply_markup,
  });
  await adminDb.collection('telegramChats').doc(String(chatId)).update({
    awaitingEditTaskId: null,
    awaitingEditChecklistMsgId: null,
    awaitingEditChecklistPage: null,
    awaitingEditPromptMsgId: null,
    lastEditListMsgId: sent?.message_id || null,
    lastEditListDate: date,
    lastEditListPage: view.safePage,
    lastEditListMode: 'list',
    updatedAt: FieldValue.serverTimestamp(),
  }).catch(() => {});
}

async function editEditTasksListMessage(
  chatId: number | string,
  messageId: number,
  userId: string,
  date: string,
  page: number,
): Promise<void> {
  const view = await buildEditTasksListView(userId, date, page);
  try {
    await telegramApi('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: view.text,
      reply_markup: view.reply_markup,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (!msg.toLowerCase().includes('message is not modified')) {
      throw err;
    }
  }
  await adminDb.collection('telegramChats').doc(String(chatId)).update({
    lastEditListMsgId: messageId,
    lastEditListDate: date,
    lastEditListPage: view.safePage,
    lastEditListMode: 'list',
    updatedAt: FieldValue.serverTimestamp(),
  }).catch(() => {});
}

async function editHoySummaryMessage(
  chatId: number | string,
  messageId: number,
  userId: string,
  date: string,
): Promise<void> {
  const payload = await buildHoyMessagePayload(userId, date);
  try {
    await telegramApi('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: payload.text,
      reply_markup: payload.reply_markup,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (!msg.toLowerCase().includes('message is not modified')) {
      throw err;
    }
  }
}

/**
 * Silently edits the user's latest /tareas and /hoy messages for that day.
 * Never sends new messages.
 */
export async function refreshLatestTelegramMessagesForUser(
  userId: string,
  date: string,
): Promise<void> {
  if (!isTelegramConfigured()) return;
  const chatsSnap = await adminDb
    .collection('telegramChats')
    .where('userId', '==', userId)
    .limit(5)
    .get();

  for (const docSnap of chatsSnap.docs) {
    const chatId = docSnap.id;
    const chatData = docSnap.data() || {};

    const checklistMsgId = Number(chatData['lastChecklistMsgId'] || 0);
    const checklistDate = String(chatData['lastChecklistDate'] || '');
    const checklistPage = Number(chatData['lastChecklistPage'] || 0);
    if (checklistMsgId > 0 && checklistDate === date) {
      await editTasksChecklistMessage(chatId, checklistMsgId, userId, date, checklistPage).catch(
        () => {},
      );
    }

    const hoyMsgId = Number(chatData['lastHoyMsgId'] || 0);
    const hoyDate = String(chatData['lastHoyDate'] || '');
    if (hoyMsgId > 0 && hoyDate === date) {
      await editHoySummaryMessage(chatId, hoyMsgId, userId, date).catch(() => {});
    }

    const editListMsgId = Number(chatData['lastEditListMsgId'] || 0);
    const editListDate = String(chatData['lastEditListDate'] || '');
    const editListPage = Number(chatData['lastEditListPage'] || 0);
    const editListMode = String(chatData['lastEditListMode'] || 'list');
    if (editListMsgId > 0 && editListDate === date && editListMode === 'list') {
      await editEditTasksListMessage(chatId, editListMsgId, userId, date, editListPage).catch(
        () => {},
      );
    }
  }
}

registerTelegramSilentRefreshHandler(refreshLatestTelegramMessagesForUser);

function buildShortTelegramLead(reply: string, hasTasks: boolean): string {
  const clean = reply.trim();
  const firstSentenceMatch = clean.match(/^[^.!?\n]+[.!?]?/);
  const shortLine = (firstSentenceMatch ? firstSentenceMatch[0] : clean).trim();
  if (!shortLine) {
    return hasTasks ? '✅ Listo, así quedó tu matriz:' : '🤔 ¿Qué actividades quieres agregar?';
  }
  return hasTasks ? `✅ ${shortLine}` : `🤔 ${shortLine}`;
}

function formatTelegramClassifiedSummary(activities: ClassifiedActivity[]): string {
  if (activities.length === 0) return '';
  const groups: Record<QuadrantKey, string[]> = { q1: [], q2: [], q3: [], q4: [] };
  for (const act of activities) {
    groups[act.quadrant].push(act.title);
  }
  return QUADRANT_ORDER.filter((q) => groups[q].length > 0)
    .map((q) => `${TELEGRAM_QUADRANT_LABEL[q]}\n${groups[q].map((t) => `• ${t}`).join('\n')}`)
    .join('\n\n');
}

function buildAssistantInlineKeyboard(params: {
  messageId: string;
  date: string;
  hasTasks: boolean;
  copyText: string;
  snapshot: TokenSnapshot;
}) {
  const { messageId, date, hasTasks, copyText, snapshot } = params;
  const trimmedCopy = copyText.trim();
  const copyBtn: TelegramInlineButton =
    trimmedCopy.length >= 1 && trimmedCopy.length <= 256
      ? { text: '📋', copy_text: { text: trimmedCopy } }
      : { text: '📋', callback_data: `cp:${messageId}` };

  const rows: TelegramInlineButton[][] = [
    [
      { text: '👍', callback_data: `fb:like:${messageId}` },
      { text: '👎', callback_data: `fb:dislike:${messageId}` },
      { text: '🔊', callback_data: `tts:${messageId}` },
      { text: '🔄', callback_data: `rw:${messageId}` },
      copyBtn,
      { text: '↩️', callback_data: `undo:${messageId}` },
    ],
  ];

  if (hasTasks) {
    rows.push([{ text: 'Enviar a Microsoft To Do', callback_data: `ms:export:${date}` }]);
  }

  rows.push([{ text: '✅ Mis tareas', callback_data: 'tl:open' }]);

  if (snapshot.plan === 'free' && !snapshot.isAdmin) {
    rows.push([{ text: '⭐ Pasar a Premium', callback_data: 'prem:info' }]);
  }

  return { inline_keyboard: rows };
}

async function sendPremiumInfoTelegram(chatId: number | string): Promise<void> {
  const bank = getBankDetailsFromSecrets();
  if (!bank.configured || !bank.details) {
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: `⚠️ Faltan datos bancarios en el servidor: ${bank.missingFields.join(', ')}.`,
    });
    return;
  }

  const { details } = bank;
  const text = [
    `⭐ Plan Premium — $${details.amountMxn} MXN por ${details.durationDays} días`,
    '40 tokens al día y 200 a la semana.',
    '',
    `🏦 Banco: ${details.bankName}`,
    `💳 CLABE: ${details.clabe}`,
    `👤 Titular: ${details.accountHolder}`,
    `📝 Concepto sugerido: ${details.concept}`,
    '',
    '1. Haz la transferencia.',
    '2. Toca "📎 Enviar comprobante" y manda tu captura.',
    '3. Espera la aprobación.',
  ].join('\n');

  await telegramApi('sendMessage', {
    chat_id: chatId,
    text,
    reply_markup: {
      inline_keyboard: [
        [
          { text: '📋 Copiar CLABE', copy_text: { text: details.clabe } },
          { text: '📋 Copiar concepto', copy_text: { text: details.concept } },
        ],
        [{ text: '📎 Enviar comprobante', callback_data: 'pay:start' }],
      ],
    },
  });
}

async function getTodayTasksSummary(userId: string, date: string): Promise<string> {
  const items = await getOrderedTasksForDate(userId, date);
  if (items.length === 0) return 'Sin actividades registradas hoy.';
  const byQ: Record<QuadrantKey, string[]> = { q1: [], q2: [], q3: [], q4: [] };
  items.forEach((item) => {
    const donePrefix = item.completed ? '✅ ' : '• ';
    byQ[item.quadrant].push(`${donePrefix}${item.title}`);
  });
  return QUADRANT_ORDER.filter((q) => byQ[q].length > 0)
    .map((q) => `${TELEGRAM_QUADRANT_LABEL[q]}\n${byQ[q].join('\n')}`)
    .join('\n\n');
}

async function getTodayTasksContextWithIds(userId: string, date: string): Promise<{
  summary: string;
  knownTerms: string[];
  taskById: Map<
    string,
    { ref: FirebaseFirestore.DocumentReference; title: string; completed: boolean; msTaskId: string }
  >;
}> {
  const snap = await adminDb
    .collection('tasks')
    .where('userId', '==', userId)
    .where('date', '==', date)
    .get();

  const taskById = new Map<
    string,
    { ref: FirebaseFirestore.DocumentReference; title: string; completed: boolean; msTaskId: string }
  >();
  const knownTerms: string[] = [];

  if (snap.empty) {
    return { summary: 'Sin actividades registradas hoy.', knownTerms, taskById };
  }

  const orderedDocs = snap.docs
    .map((d) => {
      const data = d.data();
      const rawQ = String(data['quadrant'] || 'q4') as QuadrantKey;
      const quadrant: QuadrantKey = QUADRANT_ORDER.includes(rawQ) ? rawQ : 'q4';
      const rawOrder = data['sortOrder'];
      return {
        doc: d,
        id: d.id,
        quadrant,
        title: String(data['title'] || ''),
        completed: Boolean(data['completed']),
        msTaskId: String(data['msTaskId'] || ''),
        sortOrder: typeof rawOrder === 'number' && Number.isFinite(rawOrder) ? rawOrder : null,
        createdAtMs: getCreatedAtMillis(data['createdAt']),
      };
    })
    .sort(compareOrderedTasks);

  const byQ: Record<QuadrantKey, string[]> = { q1: [], q2: [], q3: [], q4: [] };
  orderedDocs.forEach((item) => {
    if (item.title) knownTerms.push(item.title);
    taskById.set(item.id, {
      ref: item.doc.ref,
      title: item.title,
      completed: item.completed,
      msTaskId: item.msTaskId,
    });
    byQ[item.quadrant].push(`[id:${item.id}] ${item.completed ? '(completada)' : '(pendiente)'} ${item.title}`);
  });

  const summary = QUADRANT_ORDER.filter((q) => byQ[q].length > 0)
    .map((q) => `${TELEGRAM_QUADRANT_LABEL[q]}\n${byQ[q].join('\n')}`)
    .join('\n\n');

  return { summary, knownTerms, taskById };
}

async function maybeSendAppInvite(chatId: number | string, chatRef: FirebaseFirestore.DocumentReference) {
  const nextCount = await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(chatRef);
    const current = typeof snap.data()?.['assistantReplyCount'] === 'number'
      ? (snap.data()?.['assistantReplyCount'] as number)
      : 0;
    const updated = current + 1;
    tx.update(chatRef, { assistantReplyCount: updated, updatedAt: FieldValue.serverTimestamp() });
    return updated;
  });

  if (nextCount % TOKEN_CONFIG.telegram.inviteEveryNReplies === 0) {
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: '📱 Revisa y edita tu matriz completa en tiempo real en la app.',
      reply_markup: {
        inline_keyboard: [[makeOpenAppButton('Abrir Matriz Eisenhower', 'matrix')]],
      },
    });
  }
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number };
    from?: { id?: number; username?: string; first_name?: string };
    via_bot?: { id?: number; username?: string };
    text?: string;
    caption?: string;
    voice?: { file_id: string; mime_type?: string };
    audio?: { file_id: string; mime_type?: string };
    photo?: Array<{ file_id: string; file_size?: number }>;
  };
  callback_query?: {
    id: string;
    data?: string;
    from?: { id?: number; username?: string; first_name?: string };
    message?: { chat: { id: number }; message_id: number };
  };
  inline_query?: {
    id: string;
    from: { id: number; username?: string; first_name?: string };
    query: string;
  };
}

const recentUpdateIds = new Set<number>();

export async function processTelegramUpdate(update: TelegramUpdate): Promise<void> {
  if (!update || typeof update.update_id !== 'number') return;

  if (recentUpdateIds.has(update.update_id)) return;
  recentUpdateIds.add(update.update_id);
  if (recentUpdateIds.size > 2000) {
    const first = recentUpdateIds.values().next().value;
    if (typeof first === 'number') recentUpdateIds.delete(first);
  }

  // Handle inline queries immediately without writing a dedup doc per keystroke
  if (update.inline_query) {
    try {
      await handleInlineQuery(update.inline_query);
    } catch (err) {
      console.error('Telegram inline_query handler error:', err);
    }
    return;
  }

  // Idempotency lock in Firestore: never process the same Telegram update twice
  const dedupRef = adminDb.collection('telegramUpdates').doc(String(update.update_id));
  try {
    await dedupRef.create({
      updateId: update.update_id,
      processedAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    const code = (err as { code?: number | string })?.code;
    const msg = err instanceof Error ? err.message : String(err);
    if (code === 6 || code === 'ALREADY_EXISTS' || msg.includes('ALREADY_EXISTS')) {
      return;
    }
    console.error('Telegram dedup Firestore error:', err);
    const chatId = update.message?.chat.id || update.callback_query?.message?.chat.id;
    if (chatId && msg.includes('PERMISSION_DENIED')) {
      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: 'El bot ya está conectado, pero falta otorgar el permiso IAM (roles/datastore.user) al servidor en tu proyecto de Firebase para guardar datos.',
      }).catch(() => {});
      return;
    }
  }

  try {
    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query);
      return;
    }

    if (update.message) {
      await handleMessage(update.message);
    }
  } catch (err) {
    console.error('Telegram update handler error:', err);
    const chatId = update.message?.chat.id || update.callback_query?.message?.chat.id;
    if (chatId) {
      const msg = err instanceof Error ? err.message : '';
      const replyText = msg.includes('PERMISSION_DENIED')
        ? 'Falta otorgar el permiso IAM (roles/datastore.user) en tu proyecto de Firebase para conectar tu cuenta.'
        : 'Ocurrió un error al procesar tu mensaje. Intenta de nuevo en un momento.';
      await telegramApi('sendMessage', { chat_id: chatId, text: replyText }).catch(() => {});
    }
  }
}

async function linkChatWithCode(
  chatId: number,
  rawCode: string,
  from: NonNullable<TelegramUpdate['message']>['from'],
): Promise<void> {
  const key = String(chatId);
  const now = Date.now();
  const attemptState = failedCodeAttempts.get(key);
  if (attemptState && attemptState.resetAt > now && attemptState.count >= MAX_CODE_ATTEMPTS) {
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: 'Demasiados intentos con códigos incorrectos. Espera 10 minutos o genera un nuevo enlace desde la app.',
    });
    return;
  }

  const code = rawCode.replace(/\s+/g, '').trim();
  const linkRef = adminDb.collection('telegramLinks').doc(code);
  const linkSnap = await linkRef.get();

  if (!linkSnap.exists) {
    const nextCount = attemptState && attemptState.resetAt > now ? attemptState.count + 1 : 1;
    failedCodeAttempts.set(key, { count: nextCount, resetAt: now + CODE_ATTEMPT_WINDOW_MS });
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: 'Ese código de 8 dígitos no es válido. Revisa tu código o genera uno nuevo en la app (sección Conectar Telegram).',
    });
    return;
  }

  const linkData = linkSnap.data() || {};
  if (linkData['used'] || Number(linkData['expiresAt']) <= now) {
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: 'Ese código ya venció o fue utilizado. Presiona "Generar otro" en la app (vence en 10 minutos).',
    });
    return;
  }

  failedCodeAttempts.delete(key);
  const userId = String(linkData['userId']);
  const tgUsername = from?.username ? `@${from.username}` : from?.first_name || 'Telegram';
  const chatRef = adminDb.collection('telegramChats').doc(String(chatId));

  await linkRef.update({ used: true, usedAt: FieldValue.serverTimestamp() });
  await chatRef.set({
    userId,
    chatId: String(chatId),
    username: tgUsername,
    assistantReplyCount: 0,
    awaitingFeedbackForMessageId: null,
    awaitingFeedbackVote: null,
    awaitingPaymentProof: false,
    updatedAt: FieldValue.serverTimestamp(),
  });
  await adminDb.collection('users').doc(userId).update({
    telegramLinked: true,
    telegramUsername: tgUsername,
    updatedAt: FieldValue.serverTimestamp(),
  });

  await telegramApi('sendMessage', {
    chat_id: chatId,
    text: `✅ ¡Cuenta conectada con Matriz Eisenhower!\nMándame texto, nota de voz o foto con tus actividades y las ordeno al instante.\n\n${TELEGRAM_EMOJI_LEGEND}`,
  });
}

async function handleMessage(msg: NonNullable<TelegramUpdate['message']>): Promise<void> {
  const chatId = msg.chat.id;
  const chatRef = adminDb.collection('telegramChats').doc(String(chatId));
  const text = (msg.text || '').trim();
  const chatSnap = await chatRef.get();
  const isLinked = Boolean(chatSnap.exists && chatSnap.data()?.['userId']);

  // 1. Handle /start (with or without 8-digit code)
  if (/^\/start(?:@\w+)?(?:\s+|$)/i.test(text)) {
    const parts = text.split(/\s+/);
    const code = parts[1]?.trim();

    if (code) {
      await linkChatWithCode(chatId, code, msg.from);
      return;
    }

    if (isLinked) {
      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: '👋 Tu cuenta ya está conectada.\nMándame tus actividades por texto, voz o foto, o usa /tareas, /editar, /hoy, /premium o /ayuda.',
        reply_markup: {
          inline_keyboard: [
            [{ text: '✅ Mis tareas', callback_data: 'tl:open' }],
            [makeOpenAppButton('Abrir Matriz Eisenhower', 'matrix')],
          ],
        },
      });
      return;
    }

    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: '👋 Soy @MatrizEisenhower_bot.\n\nAbre la Mini App para conectar tu cuenta o envíame tu código de 8 dígitos desde Conectar Telegram.',
      reply_markup: {
        inline_keyboard: [[makeOpenAppButton('Abrir Matriz Eisenhower', 'matrix')]],
      },
    });
    return;
  }

  // 2. If not linked yet, allow sending the 8-digit code directly as text
  if (!isLinked) {
    const compactDigits = text.replace(/[\s-]+/g, '');
    if (/^\d{8}$/.test(compactDigits)) {
      await linkChatWithCode(chatId, compactDigits, msg.from);
      return;
    }

    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: '🔗 Tu chat aún no está conectado. Abre la Mini App para entrar o escríbeme tu código de 8 dígitos.',
      reply_markup: {
        inline_keyboard: [[makeOpenAppButton('Abrir Matriz Eisenhower', 'matrix')]],
      },
    });
    return;
  }

  const chatData = chatSnap.data()!;
  const userId = String(chatData['userId']);
  const today = getTodayMexicoDate();

  // 3. Handle /ayuda
  if (/^\/(ayuda|help)(?:@\w+)?$/i.test(text)) {
    if (chatData['awaitingEditTaskId']) await clearPendingEditState(chatRef);
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: [
        'ℹ️ Ayuda de Matriz Eisenhower',
        '',
        TELEGRAM_EMOJI_LEGEND,
        '',
        'Comandos:',
        '/tareas — Ver y marcar tus actividades de hoy',
        '/editar — Cambiar texto o eliminar actividades de hoy',
        '/hoy — Ver tu matriz de hoy',
        '/premium — Ver datos para Plan Premium',
        '/ayuda — Mostrar esta guía',
      ].join('\n'),
    });
    return;
  }

  // 4. Handle /tareas (interactive checklist, 0 tokens)
  if (/^\/tareas(?:@\w+)?$/i.test(text)) {
    if (chatData['awaitingEditTaskId']) await clearPendingEditState(chatRef);
    await sendTasksChecklistMessage(chatId, userId, today);
    return;
  }

  // 4b. Handle /editar (numbered edit/delete menu, 0 tokens)
  if (/^\/editar(?:@\w+)?$/i.test(text)) {
    await sendEditTasksListMessage(chatId, userId, today);
    return;
  }

  // 5. Handle /premium (available to all linked users including admin to test)
  if (/^\/premium(?:@\w+)?$/i.test(text)) {
    if (chatData['awaitingEditTaskId']) await clearPendingEditState(chatRef);
    await sendPremiumInfoTelegram(chatId);
    return;
  }

  // 6. Handle /hoy (and /matriz alias)
  if (/^\/(matriz|hoy)(?:@\w+)?$/i.test(text)) {
    if (chatData['awaitingEditTaskId']) await clearPendingEditState(chatRef);
    await syncChangesFromMicrosoft(userId, today).catch(() => {});
    const payload = await buildHoyMessagePayload(userId, today);
    const sent = await telegramApi<{ message_id?: number }>('sendMessage', {
      chat_id: chatId,
      text: payload.text,
      reply_markup: payload.reply_markup,
    });
    if (sent?.message_id) {
      await chatRef.update({
        lastHoyMsgId: sent.message_id,
        lastHoyDate: today,
        updatedAt: FieldValue.serverTimestamp(),
      }).catch(() => {});
    }
    return;
  }

  // 6. Handle /comprobante command
  if (/^\/comprobante(?:@\w+)?$/i.test(text) || text.toLowerCase() === 'enviar comprobante') {
    await chatRef.update({ awaitingPaymentProof: true, updatedAt: FieldValue.serverTimestamp() });
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: '📎 Envía ahora la captura de tu transferencia ($89 MXN). No cuesta tokens.',
    });
    return;
  }

  // 7. Handle pending payment proof photo (0 tokens)
  if (chatData['awaitingPaymentProof'] && msg.photo && msg.photo.length > 0) {
    try {
      // Pick the largest photo that is <= 480 KB raw so base64 stays safely under 700 KB
      const sorted = [...msg.photo].sort((a, b) => (a.file_size || 0) - (b.file_size || 0));
      let chosen = sorted[0];
      for (const p of sorted) {
        if (!p.file_size || p.file_size <= 480 * 1024) {
          chosen = p;
        }
      }
      const { buffer } = await downloadTelegramFile(chosen.file_id);
      const dataUrl = `data:image/jpeg;base64,${buffer.toString('base64')}`;
      if (Buffer.byteLength(dataUrl, 'utf8') > 950_000) {
        await telegramApi('sendMessage', {
          chat_id: chatId,
          text: '⚠️ La imagen pesa más de 700 KB. Mándala como foto normal o súbela en Planes dentro de la app.',
        });
        return;
      }

      const userSnap = await adminDb.collection('users').doc(userId).get();
      const userData = userSnap.data() || {};

      await adminDb.collection('payments').add({
        userId,
        userEmail: String(userData['email'] || ''),
        userName: String(userData['displayName'] || 'Usuario'),
        amountMxn: TOKEN_CONFIG.payment.priceMxn,
        status: 'pending',
        proofDataUrl: dataUrl,
        rejectionReason: '',
        source: 'telegram',
        createdAt: FieldValue.serverTimestamp(),
        reviewedAt: null,
        reviewedBy: null,
      });

      await chatRef.update({ awaitingPaymentProof: false, updatedAt: FieldValue.serverTimestamp() });

      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: '✅ Recibido. Está en revisión.',
      });
    } catch (err) {
      console.error('Telegram proof upload error:', err);
      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: '⚠️ No se pudo guardar tu comprobante. Intenta de nuevo o súbelo en Planes dentro de la app.',
      });
    }
    return;
  }

  // 6. Handle pending feedback reason (0 tokens)
  if (chatData['awaitingFeedbackForMessageId'] && text && !text.startsWith('/')) {
    const targetMessageId = String(chatData['awaitingFeedbackForMessageId']);
    const vote = chatData['awaitingFeedbackVote'] === 'dislike' ? 'dislike' : 'like';
    await saveFeedbackServer({
      userId,
      messageId: targetMessageId,
      vote,
      reason: text.slice(0, 1000),
      source: 'telegram',
    });
    await chatRef.update({
      awaitingFeedbackForMessageId: null,
      awaitingFeedbackVote: null,
      updatedAt: FieldValue.serverTimestamp(),
    });
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: 'Gracias por tu comentario, ya quedó guardado.',
    });
    return;
  }

  // Handle pending task title edit from /editar (0 Gemini, 0 tokens)
  if (chatData['awaitingEditTaskId'] && text && !text.startsWith('/')) {
    const editTaskId = String(chatData['awaitingEditTaskId']);
    const editListMsgId = Number(
      chatData['awaitingEditChecklistMsgId'] || chatData['lastEditListMsgId'] || 0,
    );
    const editListPage = Number(
      chatData['awaitingEditChecklistPage'] ?? chatData['lastEditListPage'] ?? 0,
    );
    const editPromptMsgId = Number(chatData['awaitingEditPromptMsgId'] || 0);
    const botUsername = await getTelegramBotUsername();
    const cleanNewTitle = stripLeadingBotMention(text, botUsername);

    if (!cleanNewTitle) {
      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: '⚠️ El texto no puede estar vacío.',
      });
      return;
    }

    await chatRef.update({
      awaitingEditTaskId: null,
      awaitingEditChecklistMsgId: null,
      awaitingEditChecklistPage: null,
      awaitingEditPromptMsgId: null,
      updatedAt: FieldValue.serverTimestamp(),
    });

    if (editPromptMsgId > 0) {
      await telegramApi('deleteMessage', { chat_id: chatId, message_id: editPromptMsgId }).catch(
        () => {},
      );
    }

    const taskRef = adminDb.collection('tasks').doc(editTaskId);
    const taskSnap = await taskRef.get();
    if (!taskSnap.exists || String(taskSnap.data()?.['userId'] || '') !== userId) {
      if (editListMsgId > 0) {
        await editEditTasksListMessage(chatId, editListMsgId, userId, today, editListPage).catch(
          () => {},
        );
      }
      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: '⚠️ Esa actividad ya no existe.',
      });
      return;
    }

    await taskRef.update({
      title: cleanNewTitle,
      updatedAt: FieldValue.serverTimestamp(),
    });

    const taskDate = String(taskSnap.data()?.['date'] || today);
    if (editListMsgId > 0) {
      await editEditTasksListMessage(chatId, editListMsgId, userId, taskDate, editListPage).catch(
        () => {},
      );
    }
    await syncSingleTaskToMicrosoft(userId, editTaskId, { title: cleanNewTitle }).catch(() => {});
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: '✅ Tarea actualizada',
    });
    return;
  }

  // Clear awaiting flags if user sent something else
  if (chatData['awaitingPaymentProof']) {
    await chatRef.update({ awaitingPaymentProof: false, updatedAt: FieldValue.serverTimestamp() });
  }

  // 7. Determine input modality and cost
  let actionType: 'text' | 'audio' | 'image' = 'text';
  let audioBase64: string | undefined;
  let audioMimeType: string | undefined;
  let imageBase64: string | undefined;
  let imageMimeType: string | undefined;
  let userText = text || (msg.caption || '').trim();

  if (msg.voice || msg.audio) {
    actionType = 'audio';
    const media = msg.voice || msg.audio!;
    const check = await checkTokensBeforeAction(userId, 'audio');
    if (!check.allowed) {
      await sendOutOfTokensTelegram(chatId, check.reason || 'Sin tokens disponibles.', check.nextResetAt);
      return;
    }
    const { buffer } = await downloadTelegramFile(media.file_id);
    audioBase64 = buffer.toString('base64');
    audioMimeType = media.mime_type || 'audio/ogg';
  } else if (msg.photo && msg.photo.length > 0) {
    actionType = 'image';
    const check = await checkTokensBeforeAction(userId, 'image');
    if (!check.allowed) {
      await sendOutOfTokensTelegram(chatId, check.reason || 'Sin tokens disponibles.', check.nextResetAt);
      return;
    }
    const bestPhoto = msg.photo[msg.photo.length - 1];
    const { buffer } = await downloadTelegramFile(bestPhoto.file_id);
    imageBase64 = buffer.toString('base64');
    imageMimeType = 'image/jpeg';
  } else if (userText) {
    actionType = 'text';
    const check = await checkTokensBeforeAction(userId, 'text');
    if (!check.allowed) {
      await sendOutOfTokensTelegram(chatId, check.reason || 'Sin tokens disponibles.', check.nextResetAt);
      return;
    }
  } else {
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: 'Envíame tus actividades por texto, nota de voz o foto para clasificarlas en tu matriz.',
    });
    return;
  }

  // 8. Call Gemini (never charge if Gemini fails!)
  try {
    const {
      summary: existingSummary,
      knownTerms,
      taskById,
    } = await getTodayTasksContextWithIds(userId, today);
    const result = await classifyActivities({
      text: userText,
      audioBase64,
      audioMimeType,
      imageBase64,
      imageMimeType,
      existingTasksSummary: existingSummary,
      knownTerms,
    });

    // Save new tasks and mark any mentioned completed tasks immediately
    const batchId = result.activities.length > 0 ? crypto.randomBytes(10).toString('hex') : '';
    const completedTitles: string[] = [];
    const appliedCompletedIds: string[] = [];
    const msIdsToSync: string[] = [];

    if (result.activities.length > 0 || result.completedTaskIds.length > 0) {
      const writeBatch = adminDb.batch();
      for (const act of result.activities) {
        const taskRef = adminDb.collection('tasks').doc();
        writeBatch.set(taskRef, {
          userId,
          title: act.title,
          quadrant: act.quadrant,
          date: today,
          completed: false,
          source: 'telegram',
          batchId,
          msTaskId: '',
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      for (const taskId of result.completedTaskIds) {
        const match = taskById.get(taskId);
        if (!match || match.completed) continue;
        writeBatch.update(match.ref, {
          completed: true,
          updatedAt: FieldValue.serverTimestamp(),
        });
        completedTitles.push(match.title);
        appliedCompletedIds.push(taskId);
        if (match.msTaskId) msIdsToSync.push(taskId);
      }
      await writeBatch.commit();
    }

    if (msIdsToSync.length > 0) {
      await Promise.all(
        msIdsToSync.map((taskId) =>
          syncSingleTaskCompletionToMicrosoft(userId, taskId, true).catch(() => {}),
        ),
      );
    }

    // Deduct tokens AFTER Gemini succeeds
    const { snapshot, usageLine } = await deductTokensAfterSuccess(userId, actionType);
    const tgTokenLine = formatTelegramTokenUsageLine(actionType, snapshot);

    // Save user + assistant messages to Firestore
    const cleanOriginalInput = result.extractedText || userText || (actionType === 'image' ? 'Imagen con actividades' : 'Audio con actividades');
    await adminDb.collection('messages').add({
      userId,
      role: 'user',
      content: cleanOriginalInput.slice(0, 4000),
      inputType: actionType,
      source: 'telegram',
      tokenFooter: '',
      date: today,
      batchId: '',
      undone: false,
      originalUserInput: '',
      feedbackVote: 'none',
      feedbackReason: '',
      createdAt: FieldValue.serverTimestamp(),
    });

    const plainSummary = formatClassifiedSummaryText(result.activities);
    const plainCompleted =
      completedTitles.length > 0
        ? `Completadas:\n${completedTitles.map((t) => `- ${t}`).join('\n')}`
        : '';
    const appExtra = [plainCompleted, plainSummary].filter(Boolean).join('\n\n');
    const appBody = appExtra ? `${result.reply}\n\n${appExtra}` : result.reply;

    const hasAnyAction = result.activities.length > 0 || completedTitles.length > 0;
    const tgLead = buildShortTelegramLead(result.reply, hasAnyAction);
    const tgCompleted =
      completedTitles.length > 0
        ? `✅ Completadas\n${completedTitles.map((t) => `• ${t}`).join('\n')}`
        : '';
    const tgSummary = formatTelegramClassifiedSummary(result.activities);
    const tgExtra = [tgCompleted, tgSummary].filter(Boolean).join('\n\n');
    const tgBody = tgExtra ? `${tgLead}\n\n${tgExtra}` : tgLead;

    const assistantMsgRef = await adminDb.collection('messages').add({
      userId,
      role: 'assistant',
      content: appBody.slice(0, 4000),
      telegramCopyText: tgBody.slice(0, 4000),
      inputType: actionType,
      source: 'telegram',
      tokenFooter: usageLine,
      date: today,
      batchId,
      completedTaskIds: appliedCompletedIds,
      undone: false,
      originalUserInput: cleanOriginalInput.slice(0, 2000),
      feedbackVote: 'none',
      feedbackReason: '',
      createdAt: FieldValue.serverTimestamp(),
    });

    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: `${tgBody}\n\n${tgTokenLine}`,
      reply_markup: buildAssistantInlineKeyboard({
        messageId: assistantMsgRef.id,
        date: today,
        hasTasks: result.activities.length > 0,
        copyText: tgBody,
        snapshot,
      }),
    });

    await maybeSendAppInvite(chatId, chatRef);
  } catch (err) {
    console.error('Telegram classification error:', err);
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: '⚠️ No pude procesar tu mensaje ahora. No se cobraron tokens. Intenta de nuevo.',
    });
  }
}

async function handleInlineQuery(
  iq: NonNullable<TelegramUpdate['inline_query']>,
): Promise<void> {
  const fromId = iq.from?.id;
  if (!fromId) {
    await telegramApi('answerInlineQuery', {
      inline_query_id: iq.id,
      results: [],
      cache_time: 0,
      is_personal: true,
    }).catch(() => {});
    return;
  }

  const chatSnap = await adminDb.collection('telegramChats').doc(String(fromId)).get();
  const chatData = chatSnap.exists ? chatSnap.data() || {} : {};
  const userId = String(chatData['userId'] || '');
  const editTaskId = String(chatData['awaitingEditTaskId'] || '');

  if (!userId || !editTaskId) {
    await telegramApi('answerInlineQuery', {
      inline_query_id: iq.id,
      results: [],
      cache_time: 0,
      is_personal: true,
    }).catch(() => {});
    return;
  }

  const taskSnap = await adminDb.collection('tasks').doc(editTaskId).get();
  if (!taskSnap.exists || String(taskSnap.data()?.['userId'] || '') !== userId) {
    await telegramApi('answerInlineQuery', {
      inline_query_id: iq.id,
      results: [],
      cache_time: 0,
      is_personal: true,
    }).catch(() => {});
    return;
  }

  const botUsername = await getTelegramBotUsername();
  const cleanQuery = stripLeadingBotMention(iq.query || '', botUsername);
  const results = buildInlineSaveResults(cleanQuery, editTaskId);

  await telegramApi('answerInlineQuery', {
    inline_query_id: iq.id,
    results,
    cache_time: 0,
    is_personal: true,
  }).catch(() => {});
}

async function handleCallbackQuery(
  cb: NonNullable<TelegramUpdate['callback_query']>,
): Promise<void> {
  const data = cb.data || '';
  const chatId = cb.message?.chat.id;
  const messageId = cb.message?.message_id;
  if (!chatId) return;

  const isChecklistCallback = data.startsWith('tl:');
  const isEditMenuCallback = data.startsWith('te:');
  if (!isChecklistCallback && !isEditMenuCallback) {
    await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
  }

  const chatRef = adminDb.collection('telegramChats').doc(String(chatId));
  const chatSnap = await chatRef.get();
  if (!chatSnap.exists || !chatSnap.data()?.['userId']) {
    if (isChecklistCallback || isEditMenuCallback) {
      await telegramApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: 'Primero conecta tu cuenta desde la app.',
        show_alert: true,
      }).catch(() => {});
    }
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: 'Primero conecta tu cuenta desde la aplicación web.',
    });
    return;
  }
  const userId = String(chatSnap.data()!['userId']);

  // /editar numbered menu callbacks (0 Gemini, 0 tokens)
  if (isEditMenuCallback) {
    const today = getTodayMexicoDate();

    if (data === 'te:noop') {
      await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      return;
    }

    if (data === 'te:open') {
      await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      await sendEditTasksListMessage(chatId, userId, today);
      return;
    }

    if (data === 'te:close') {
      await clearPendingEditState(chatRef);
      await chatRef
        .update({ lastEditListMsgId: null, lastEditListMode: null })
        .catch(() => {});
      await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      if (messageId) {
        try {
          await telegramApi('deleteMessage', { chat_id: chatId, message_id: messageId });
        } catch {
          await telegramApi('editMessageText', {
            chat_id: chatId,
            message_id: messageId,
            text: '✅ Menú cerrado.',
            reply_markup: { inline_keyboard: [] },
          }).catch(() => {});
        }
      }
      return;
    }

    if (data.startsWith('te:pg:') || data.startsWith('te:bk:')) {
      const targetPage = Number.parseInt(data.slice(6), 10) || 0;
      await clearPendingEditState(chatRef);
      await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      if (messageId) {
        await editEditTasksListMessage(chatId, messageId, userId, today, targetPage);
      }
      return;
    }

    if (data.startsWith('te:rf:')) {
      const targetPage = Number.parseInt(data.slice(6), 10) || 0;
      await clearPendingEditState(chatRef);
      await syncChangesFromMicrosoft(userId, today).catch(() => {});
      if (messageId) {
        await editEditTasksListMessage(chatId, messageId, userId, today, targetPage);
      }
      await telegramApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: '🔄 Lista actualizada',
      }).catch(() => {});
      return;
    }

    // User tapped a task number in /editar -> show task detail + store awaitingEditTaskId
    // (must store now because switch_inline_query_current_chat does NOT fire a callback_query)
    if (data.startsWith('te:pk:')) {
      const rest = data.slice(6);
      const sepIdx = rest.indexOf(':');
      const targetPage = sepIdx > 0 ? Number.parseInt(rest.slice(0, sepIdx), 10) || 0 : 0;
      const taskId = sepIdx > 0 ? rest.slice(sepIdx + 1) : '';
      const taskSnap = taskId ? await adminDb.collection('tasks').doc(taskId).get() : null;

      if (!taskSnap || !taskSnap.exists || String(taskSnap.data()?.['userId'] || '') !== userId) {
        await clearPendingEditState(chatRef);
        await telegramApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Esta actividad ya no existe. Actualizando...',
          show_alert: true,
        }).catch(() => {});
        if (messageId) {
          await editEditTasksListMessage(chatId, messageId, userId, today, targetPage);
        }
        return;
      }

      const taskData = taskSnap.data() || {};
      const rawQ = String(taskData['quadrant'] || 'q4') as QuadrantKey;
      const quadrant: QuadrantKey = QUADRANT_ORDER.includes(rawQ) ? rawQ : 'q4';
      const detailView = buildEditTaskDetailView(
        {
          id: taskSnap.id,
          title: String(taskData['title'] || ''),
          quadrant,
          completed: Boolean(taskData['completed']),
        },
        targetPage,
      );

      await chatRef
        .update({
          awaitingEditTaskId: taskSnap.id,
          awaitingEditChecklistMsgId: messageId || null,
          awaitingEditChecklistPage: targetPage,
          awaitingEditPromptMsgId: null,
          lastEditListMsgId: messageId || null,
          lastEditListDate: today,
          lastEditListPage: targetPage,
          lastEditListMode: 'detail',
          updatedAt: FieldValue.serverTimestamp(),
        })
        .catch(() => {});

      if (messageId) {
        await telegramApi('editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: detailView.text,
          reply_markup: detailView.reply_markup,
        }).catch(() => {});
      }
      await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      return;
    }

    // Fallback when task title is too long for switch_inline_query_current_chat
    if (data.startsWith('te:tx:')) {
      const rest = data.slice(6);
      const sepIdx = rest.indexOf(':');
      const targetPage = sepIdx > 0 ? Number.parseInt(rest.slice(0, sepIdx), 10) || 0 : 0;
      const taskId = sepIdx > 0 ? rest.slice(sepIdx + 1) : '';
      const taskSnap = taskId ? await adminDb.collection('tasks').doc(taskId).get() : null;

      if (!taskSnap || !taskSnap.exists || String(taskSnap.data()?.['userId'] || '') !== userId) {
        await clearPendingEditState(chatRef);
        await telegramApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Esta actividad ya no existe.',
          show_alert: true,
        }).catch(() => {});
        if (messageId) {
          await editEditTasksListMessage(chatId, messageId, userId, today, targetPage);
        }
        return;
      }

      const currentTitle = String(taskSnap.data()?.['title'] || '');
      const promptMsg = await telegramApi<{ message_id?: number }>('sendMessage', {
        chat_id: chatId,
        text: `✏️ Ese texto es largo para precargarlo. Escribe el nuevo texto para:\n\n${currentTitle}`,
        reply_markup: {
          inline_keyboard: [[{ text: 'Cancelar', callback_data: 'tl:edcancel' }]],
        },
      });
      await chatRef
        .update({
          awaitingEditTaskId: taskId,
          awaitingEditChecklistMsgId: messageId || null,
          awaitingEditChecklistPage: targetPage,
          awaitingEditPromptMsgId: promptMsg?.message_id || null,
          updatedAt: FieldValue.serverTimestamp(),
        })
        .catch(() => {});
      await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      return;
    }

    // Ask confirmation before deleting task
    if (data.startsWith('te:da:')) {
      const rest = data.slice(6);
      const sepIdx = rest.indexOf(':');
      const targetPage = sepIdx > 0 ? Number.parseInt(rest.slice(0, sepIdx), 10) || 0 : 0;
      const taskId = sepIdx > 0 ? rest.slice(sepIdx + 1) : '';
      const taskSnap = taskId ? await adminDb.collection('tasks').doc(taskId).get() : null;

      if (!taskSnap || !taskSnap.exists || String(taskSnap.data()?.['userId'] || '') !== userId) {
        await clearPendingEditState(chatRef);
        await telegramApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Esta actividad ya no existe.',
          show_alert: true,
        }).catch(() => {});
        if (messageId) {
          await editEditTasksListMessage(chatId, messageId, userId, today, targetPage);
        }
        return;
      }

      const taskData = taskSnap.data() || {};
      const rawQ = String(taskData['quadrant'] || 'q4') as QuadrantKey;
      const quadrant: QuadrantKey = QUADRANT_ORDER.includes(rawQ) ? rawQ : 'q4';
      const confirmView = buildEditDeleteConfirmView(
        { id: taskSnap.id, title: String(taskData['title'] || ''), quadrant },
        targetPage,
      );

      await clearPendingEditState(chatRef);
      await chatRef.update({ lastEditListMode: 'confirm' }).catch(() => {});

      if (messageId) {
        await telegramApi('editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: confirmView.text,
          reply_markup: confirmView.reply_markup,
        }).catch(() => {});
      }
      await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      return;
    }

    // Confirmed delete everywhere (Firestore + To Do + silent Telegram refresh, 0 tokens)
    if (data.startsWith('te:dl:')) {
      const rest = data.slice(6);
      const sepIdx = rest.indexOf(':');
      const targetPage = sepIdx > 0 ? Number.parseInt(rest.slice(0, sepIdx), 10) || 0 : 0;
      const taskId = sepIdx > 0 ? rest.slice(sepIdx + 1) : '';
      await clearPendingEditState(chatRef);

      if (!taskId) {
        await telegramApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Esta actividad ya no existe.',
          show_alert: true,
        }).catch(() => {});
        return;
      }

      try {
        const res = await deleteTaskEverywhere(userId, taskId);
        if (messageId) {
          await editEditTasksListMessage(chatId, messageId, userId, today, targetPage);
        }
        await telegramApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: res.deleted ? '🗑️ Eliminada' : 'Esta actividad ya no existía.',
        }).catch(() => {});
      } catch {
        await telegramApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Solo puedes eliminar tus propias actividades.',
          show_alert: true,
        }).catch(() => {});
      }
      return;
    }

    await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
    return;
  }

  // Interactive tasks checklist callbacks (0 Gemini, 0 tokens)
  if (isChecklistCallback) {
    const today = getTodayMexicoDate();

    if (data === 'tl:noop') {
      await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      return;
    }

    if (data === 'tl:open') {
      await clearPendingEditState(chatRef);
      await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      await sendTasksChecklistMessage(chatId, userId, today);
      return;
    }

    if (data === 'tl:close') {
      await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      if (messageId) {
        try {
          await telegramApi('deleteMessage', { chat_id: chatId, message_id: messageId });
        } catch {
          await telegramApi('editMessageText', {
            chat_id: chatId,
            message_id: messageId,
            text: '✅ Lista cerrada.',
            reply_markup: { inline_keyboard: [] },
          }).catch(() => {});
        }
      }
      return;
    }

    if (data.startsWith('tl:pg:')) {
      const targetPage = Number.parseInt(data.slice('tl:pg:'.length), 10) || 0;
      await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      if (messageId) {
        await editTasksChecklistMessage(chatId, messageId, userId, today, targetPage);
      }
      return;
    }

    if (data.startsWith('tl:rf:')) {
      const targetPage = Number.parseInt(data.slice('tl:rf:'.length), 10) || 0;
      await syncChangesFromMicrosoft(userId, today).catch(() => {});
      if (messageId) {
        await editTasksChecklistMessage(chatId, messageId, userId, today, targetPage);
      }
      await telegramApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: '🔄 Lista actualizada',
      }).catch(() => {});
      return;
    }

    // Cancel edit prompt
    if (data === 'tl:edcancel') {
      await clearPendingEditState(chatRef);
      await telegramApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: 'Edición cancelada',
      }).catch(() => {});
      if (messageId) {
        await telegramApi('deleteMessage', { chat_id: chatId, message_id: messageId }).catch(() => {});
      }
      return;
    }

    if (data.startsWith('tl:tg:')) {
      const rest = data.slice('tl:tg:'.length);
      const sepIdx = rest.indexOf(':');
      const targetPage = sepIdx > 0 ? Number.parseInt(rest.slice(0, sepIdx), 10) || 0 : 0;
      const taskId = sepIdx > 0 ? rest.slice(sepIdx + 1) : '';

      if (!taskId) {
        await telegramApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Esta actividad ya no existe. Actualizando la lista...',
          show_alert: true,
        }).catch(() => {});
        if (messageId) {
          await editTasksChecklistMessage(chatId, messageId, userId, today, targetPage);
        }
        return;
      }

      const taskRef = adminDb.collection('tasks').doc(taskId);
      const taskSnap = await taskRef.get();

      if (!taskSnap.exists) {
        await telegramApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Esta actividad ya no existe. Actualizando la lista...',
          show_alert: true,
        }).catch(() => {});
        if (messageId) {
          await editTasksChecklistMessage(chatId, messageId, userId, today, targetPage);
        }
        return;
      }

      const taskData = taskSnap.data() || {};
      if (String(taskData['userId'] || '') !== userId) {
        await telegramApi('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Solo puedes modificar tus propias actividades.',
          show_alert: true,
        }).catch(() => {});
        return;
      }

      const nextCompleted = !Boolean(taskData['completed']);
      await taskRef.update({
        completed: nextCompleted,
        updatedAt: FieldValue.serverTimestamp(),
      });

      if (messageId) {
        await editTasksChecklistMessage(chatId, messageId, userId, today, targetPage);
      }

      await telegramApi('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: nextCompleted ? '✅ Completada' : '⬜ Pendiente',
      }).catch(() => {});

      const taskDate = String(taskData['date'] || today);
      if (String(taskData['msTaskId'] || '')) {
        await syncSingleTaskCompletionToMicrosoft(userId, taskId, nextCompleted).catch((err) => {
          console.error('Telegram toggle -> MS To Do sync error:', err);
        });
      }
      await refreshLatestTelegramMessagesForUser(userId, taskDate);
      return;
    }

    await telegramApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
    return;
  }

  // Premium transfer info
  if (data === 'prem:info') {
    await sendPremiumInfoTelegram(chatId);
    return;
  }

  // Payment proof prompt
  if (data === 'pay:start') {
    await chatRef.update({ awaitingPaymentProof: true, updatedAt: FieldValue.serverTimestamp() });
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: '📎 Envía ahora la captura de tu transferencia ($89 MXN). No cuesta tokens.',
    });
    return;
  }

  // Copy long response (> 256 chars) in one-tap code block (0 tokens)
  if (data.startsWith('cp:')) {
    const msgId = data.slice('cp:'.length);
    const msgSnap = await adminDb.collection('messages').doc(msgId).get();
    if (!msgSnap.exists || msgSnap.data()?.['userId'] !== userId) {
      await telegramApi('sendMessage', { chat_id: chatId, text: '⚠️ No se encontró ese mensaje.' });
      return;
    }
    const textToCopy = String(
      msgSnap.data()?.['telegramCopyText'] || msgSnap.data()?.['content'] || '',
    ).trim();
    if (!textToCopy) {
      await telegramApi('sendMessage', { chat_id: chatId, text: '⚠️ No hay texto para copiar.' });
      return;
    }
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: `📋 Toca el bloque para copiar:\n<pre>${escapeTelegramHtml(textToCopy.slice(0, 3900))}</pre>`,
      parse_mode: 'HTML',
    });
    return;
  }

  // Feedback like/dislike
  if (data.startsWith('fb:like:') || data.startsWith('fb:dislike:')) {
    const [, voteRaw, msgId] = data.split(':');
    const vote = voteRaw === 'dislike' ? 'dislike' : 'like';
    await chatRef.update({
      awaitingFeedbackForMessageId: msgId,
      awaitingFeedbackVote: vote,
      updatedAt: FieldValue.serverTimestamp(),
    });
    const question = vote === 'like' ? '👍 ¿Por qué te gustó?' : '👎 ¿Por qué no te gustó?';
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: `${question} Escríbelo aquí o presiona Omitir.`,
      reply_markup: {
        inline_keyboard: [[{ text: 'Omitir', callback_data: `fb:skip:${vote}:${msgId}` }]],
      },
    });
    return;
  }

  // Feedback skip
  if (data.startsWith('fb:skip:')) {
    const [, , voteRaw, msgId] = data.split(':');
    const vote = voteRaw === 'dislike' ? 'dislike' : 'like';
    await saveFeedbackServer({
      userId,
      messageId: msgId,
      vote,
      reason: '',
      source: 'telegram',
    });
    await chatRef.update({
      awaitingFeedbackForMessageId: null,
      awaitingFeedbackVote: null,
      updatedAt: FieldValue.serverTimestamp(),
    });
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text: '✅ Opinión guardada.',
    });
    return;
  }

  // Undo batch (0 tokens)
  if (data.startsWith('undo:')) {
    const msgId = data.slice('undo:'.length);
    const undoneCount = await undoMessageBatchServer(userId, msgId);
    await telegramApi('sendMessage', {
      chat_id: chatId,
      text:
        undoneCount > 0
          ? `↩️ Listo, se quitaron ${undoneCount} actividades de tu matriz.`
          : '↩️ No hay actividades pendientes por deshacer en ese mensaje.',
    });
    return;
  }

  // Listen / Voice note (costs 1 token in Telegram)
  if (data.startsWith('tts:')) {
    const msgId = data.slice('tts:'.length);
    const check = await checkTokensBeforeAction(userId, 'listen_telegram');
    if (!check.allowed) {
      await sendOutOfTokensTelegram(chatId, check.reason || 'Sin tokens disponibles.', check.nextResetAt);
      return;
    }

    const msgSnap = await adminDb.collection('messages').doc(msgId).get();
    if (!msgSnap.exists || msgSnap.data()?.['userId'] !== userId) {
      await telegramApi('sendMessage', { chat_id: chatId, text: '⚠️ No se encontró ese mensaje.' });
      return;
    }

    try {
      const content = String(msgSnap.data()?.['content'] || '');
      const wavBuffer = await generateSpeechWav(content);
      let finalAudio = wavBuffer;
      let isOggVoice = false;
      try {
        finalAudio = await convertWavToOggOpus(wavBuffer);
        isOggVoice = true;
      } catch (convErr) {
        console.warn('OGG conversion fallback to WAV audio:', convErr);
      }
      const { snapshot } = await deductTokensAfterSuccess(userId, 'listen_telegram');
      const tgTokenLine = formatTelegramTokenUsageLine('listen_telegram', snapshot);
      await sendTelegramVoiceOrAudio(chatId, finalAudio, isOggVoice, tgTokenLine);
    } catch (err) {
      console.error('Telegram TTS error:', err);
      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: '⚠️ No se pudo generar la nota de voz ahora. No se cobraron tokens.',
      });
    }
    return;
  }

  // Rewrite (costs 1 token)
  if (data.startsWith('rw:')) {
    const msgId = data.slice('rw:'.length);
    const check = await checkTokensBeforeAction(userId, 'rewrite');
    if (!check.allowed) {
      await sendOutOfTokensTelegram(chatId, check.reason || 'Sin tokens disponibles.', check.nextResetAt);
      return;
    }

    const msgSnap = await adminDb.collection('messages').doc(msgId).get();
    if (!msgSnap.exists || msgSnap.data()?.['userId'] !== userId) {
      await telegramApi('sendMessage', { chat_id: chatId, text: '⚠️ No se encontró ese mensaje.' });
      return;
    }

    const originalInput = String(msgSnap.data()?.['originalUserInput'] || '');
    const targetDate = String(msgSnap.data()?.['date'] || getTodayMexicoDate());
    if (!originalInput) {
      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: '⚠️ No hay texto original para volver a clasificar.',
      });
      return;
    }

    try {
      const existingSummary = await getTodayTasksSummary(userId, targetDate);
      const result = await classifyActivities({
        text: originalInput,
        existingTasksSummary: existingSummary,
        isRewrite: true,
      });

      // Undo previous tasks from that message before saving the rewritten set
      await undoMessageBatchServer(userId, msgId);

      const batchId = result.activities.length > 0 ? crypto.randomBytes(10).toString('hex') : '';
      if (result.activities.length > 0) {
        const writeBatch = adminDb.batch();
        for (const act of result.activities) {
          const taskRef = adminDb.collection('tasks').doc();
          writeBatch.set(taskRef, {
            userId,
            title: act.title,
            quadrant: act.quadrant,
            date: targetDate,
            completed: false,
            source: 'telegram',
            batchId,
            msTaskId: '',
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
        await writeBatch.commit();
      }

      const { snapshot, usageLine } = await deductTokensAfterSuccess(userId, 'rewrite');
      const tgTokenLine = formatTelegramTokenUsageLine('rewrite', snapshot);

      const plainSummary = formatClassifiedSummaryText(result.activities);
      const appBody = plainSummary ? `${result.reply}\n\n${plainSummary}` : result.reply;

      const tgLead = buildShortTelegramLead(result.reply, result.activities.length > 0);
      const tgSummary = formatTelegramClassifiedSummary(result.activities);
      const tgBody = tgSummary ? `${tgLead}\n\n${tgSummary}` : tgLead;

      const newMsgRef = await adminDb.collection('messages').add({
        userId,
        role: 'assistant',
        content: appBody.slice(0, 4000),
        telegramCopyText: tgBody.slice(0, 4000),
        inputType: 'rewrite',
        source: 'telegram',
        tokenFooter: usageLine,
        date: targetDate,
        batchId,
        undone: false,
        originalUserInput: originalInput.slice(0, 2000),
        feedbackVote: 'none',
        feedbackReason: '',
        createdAt: FieldValue.serverTimestamp(),
      });

      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: `${tgBody}\n\n${tgTokenLine}`,
        reply_markup: buildAssistantInlineKeyboard({
          messageId: newMsgRef.id,
          date: targetDate,
          hasTasks: result.activities.length > 0,
          copyText: tgBody,
          snapshot,
        }),
      });

      await maybeSendAppInvite(chatId, chatRef);
    } catch (err) {
      console.error('Telegram rewrite error:', err);
      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: '⚠️ No se pudo volver a escribir la respuesta. No se cobraron tokens.',
      });
    }
    return;
  }

  // Export to Microsoft To Do (0 tokens)
  if (data.startsWith('ms:export:')) {
    const targetDate = data.slice('ms:export:'.length) || getTodayMexicoDate();
    if (!isMicrosoftConfigured()) {
      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: '⚠️ Falta configurar Microsoft To Do en el servidor.',
      });
      return;
    }
    try {
      const result = await exportTasksToMicrosoftToDo(userId, targetDate);
      const msgText =
        result.totalPending === 0
          ? '📭 No tienes actividades para enviar hoy.'
          : result.exportedCount === 0 && result.updatedCount > 0
            ? `✅ Se actualizaron ${result.updatedCount} actividades en "${result.listName}" en Microsoft To Do.`
            : result.updatedCount > 0
              ? `✅ Se enviaron ${result.exportedCount} actividades nuevas y se actualizaron ${result.updatedCount} en "${result.listName}" en Microsoft To Do.`
              : `✅ Se enviaron ${result.exportedCount} actividades a "${result.listName}" en Microsoft To Do.`;
      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: msgText,
      });
    } catch (err) {
      if (isMicrosoftNotConnectedError(err)) {
        await telegramApi('sendMessage', {
          chat_id: chatId,
          text: '🔗 Primero conecta tu cuenta de Microsoft',
          reply_markup: {
            inline_keyboard: [
              [makeOpenAppButton('Conectar Microsoft To Do', 'microsoft')],
            ],
          },
        });
        return;
      }

      const errMsg = err instanceof Error ? err.message : 'Error desconocido al exportar.';
      await telegramApi('sendMessage', {
        chat_id: chatId,
        text: `⚠️ No se pudo enviar a Microsoft To Do: ${errMsg}`,
        reply_markup: {
          inline_keyboard: [
            [{ text: 'Reintentar exportación', callback_data: `ms:export:${targetDate}` }],
            [makeOpenAppButton('Abrir Microsoft To Do', 'microsoft')],
          ],
        },
      });
    }
  }
}

async function sendOutOfTokensTelegram(
  chatId: number | string,
  reason: string,
  resetAt?: string | null,
): Promise<void> {
  const resetText = resetAt
    ? ` Se recarga el ${new Date(resetAt).toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })}.`
    : '';
  await telegramApi('sendMessage', {
    chat_id: chatId,
    text: `⏳ ${reason}${resetText}\nAún puedes editar y exportar tu matriz en la app, o pasar a Premium.`,
    reply_markup: {
      inline_keyboard: [
        [{ text: '⭐ Pasar a Premium', callback_data: 'prem:info' }],
        [makeOpenAppButton('Ver Planes en la app', 'plans')],
      ],
    },
  });
}

export async function saveFeedbackServer(params: {
  userId: string;
  messageId: string;
  vote: 'like' | 'dislike';
  reason: string;
  source: 'app' | 'telegram';
}): Promise<void> {
  const msgRef = adminDb.collection('messages').doc(params.messageId);
  const msgSnap = await msgRef.get();
  if (!msgSnap.exists || msgSnap.data()?.['userId'] !== params.userId) {
    throw new Error('Mensaje no encontrado.');
  }
  const userSnap = await adminDb.collection('users').doc(params.userId).get();
  const userEmail = String(userSnap.data()?.['email'] || '');

  await msgRef.update({
    feedbackVote: params.vote,
    feedbackReason: params.reason.slice(0, 1000),
  });

  await adminDb.collection('feedback').add({
    userId: params.userId,
    userEmail,
    messageId: params.messageId,
    assistantText: String(msgSnap.data()?.['content'] || '').slice(0, 2000),
    vote: params.vote,
    reason: params.reason.slice(0, 1000),
    source: params.source,
    createdAt: FieldValue.serverTimestamp(),
  });
}

export async function undoMessageBatchServer(userId: string, messageId: string): Promise<number> {
  const msgRef = adminDb.collection('messages').doc(messageId);
  const msgSnap = await msgRef.get();
  if (!msgSnap.exists || msgSnap.data()?.['userId'] !== userId) {
    return 0;
  }
  const data = msgSnap.data()!;
  if (data['undone'] === true) {
    return 0;
  }

  const batchId = String(data['batchId'] || '');
  const completedTaskIds = Array.isArray(data['completedTaskIds'])
    ? (data['completedTaskIds'] as unknown[]).filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      )
    : [];

  if (!batchId && completedTaskIds.length === 0) {
    return 0;
  }

  const writeBatch = adminDb.batch();
  let affectedCount = 0;

  if (batchId) {
    const tasksSnap = await adminDb
      .collection('tasks')
      .where('userId', '==', userId)
      .where('batchId', '==', batchId)
      .get();
    tasksSnap.docs.forEach((d) => writeBatch.delete(d.ref));
    affectedCount += tasksSnap.size;
  }

  const msRevertIds: string[] = [];
  for (const taskId of completedTaskIds) {
    const tRef = adminDb.collection('tasks').doc(taskId);
    const tSnap = await tRef.get();
    if (tSnap.exists && tSnap.data()?.['userId'] === userId && tSnap.data()?.['completed'] === true) {
      writeBatch.update(tRef, {
        completed: false,
        updatedAt: FieldValue.serverTimestamp(),
      });
      affectedCount += 1;
      if (String(tSnap.data()?.['msTaskId'] || '')) {
        msRevertIds.push(taskId);
      }
    }
  }

  writeBatch.update(msgRef, { undone: true });
  await writeBatch.commit();

  if (msRevertIds.length > 0) {
    await Promise.all(
      msRevertIds.map((taskId) =>
        syncSingleTaskCompletionToMicrosoft(userId, taskId, false).catch(() => {}),
      ),
    );
  }

  return affectedCount;
}
