import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin.ts';
import { encryptSecret, decryptSecret, isEncryptionConfigured } from './crypto.ts';
import { QUADRANT_ORDER, type QuadrantKey } from '../src/config/tokens.ts';
import { triggerSilentTelegramRefresh } from './telegramSilentSync.ts';

const MS_AUTHORIZE_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize';
const MS_TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const MS_SCOPE = 'Tasks.ReadWrite offline_access';
const MS_GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
const MATRIX_LIST_NAME = 'Matriz Eisenhower';

export const MS_STATE_COOKIE_NAME = 'ms_oauth_state_nonce';
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 1000;

export class MicrosoftNotConnectedError extends Error {
  readonly code = 'MS_NOT_CONNECTED';

  constructor(message = 'Primero conecta tu cuenta de Microsoft.') {
    super(message);
    this.name = 'MicrosoftNotConnectedError';
  }
}

export function isMicrosoftNotConnectedError(err: unknown): boolean {
  return (
    err instanceof MicrosoftNotConnectedError ||
    (typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: string }).code === 'MS_NOT_CONNECTED')
  );
}

interface PendingMsState {
  nonceHash: string;
  userId: string;
  expiresAt: number;
}

const globalStore = globalThis as typeof globalThis & {
  __msOAuthPendingStates?: Map<string, PendingMsState>;
};

const pendingStates = (globalStore.__msOAuthPendingStates ??= new Map());

export function getAppUrl(): string {
  const raw = process.env['APP_URL'] || 'http://localhost:3000';
  return raw.replace(/\/+$/, '');
}

export function getMsRedirectUri(): string {
  return `${getAppUrl()}/auth/ms/callback`;
}

export function isMicrosoftConfigured(): boolean {
  return Boolean(
    process.env['MS_CLIENT_ID']?.trim() &&
      process.env['MS_CLIENT_SECRET']?.trim() &&
      isEncryptionConfigured(),
  );
}

export function getMicrosoftMissingSecrets(): string[] {
  const missing: string[] = [];
  if (!process.env['MS_CLIENT_ID']?.trim()) missing.push('MS_CLIENT_ID');
  if (!process.env['MS_CLIENT_SECRET']?.trim()) missing.push('MS_CLIENT_SECRET');
  if (!isEncryptionConfigured()) missing.push('TOKEN_ENCRYPTION_KEY');
  return missing;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function createMicrosoftAuthUrl(userId: string): { url: string; nonce: string } {
  const clientId = process.env['MS_CLIENT_ID']?.trim();
  if (!clientId) {
    throw new Error('Falta configurar MS_CLIENT_ID.');
  }

  const now = Date.now();
  for (const [k, v] of pendingStates.entries()) {
    if (v.expiresAt <= now) pendingStates.delete(k);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldest = pendingStates.keys().next().value;
    if (!oldest) break;
    pendingStates.delete(oldest);
  }

  const state = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomBytes(32).toString('hex');
  pendingStates.set(state, {
    nonceHash: sha256Hex(nonce),
    userId,
    expiresAt: now + STATE_TTL_MS,
  });

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: getMsRedirectUri(),
    response_mode: 'query',
    scope: MS_SCOPE,
    state,
  });

  return {
    url: `${MS_AUTHORIZE_URL}?${params.toString()}`,
    nonce,
  };
}

export function consumeMicrosoftState(
  incomingState: string | undefined,
  cookieNonce: string | undefined,
): { valid: boolean; userId?: string } {
  if (!incomingState || !cookieNonce) return { valid: false };
  const entry = pendingStates.get(incomingState);
  if (!entry) return { valid: false };
  pendingStates.delete(incomingState);
  if (entry.expiresAt <= Date.now()) return { valid: false };

  const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return { valid: false };
  }
  return { valid: true, userId: entry.userId };
}

export async function exchangeMicrosoftCodeAndSave(userId: string, code: string): Promise<void> {
  const clientId = process.env['MS_CLIENT_ID']?.trim() || '';
  const clientSecret = process.env['MS_CLIENT_SECRET']?.trim() || '';

  const tokenResp = await fetch(MS_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'authorization_code',
      code,
      redirect_uri: getMsRedirectUri(),
      scope: MS_SCOPE,
    }),
  });

  const tokenData = (await tokenResp.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!tokenResp.ok || !tokenData.access_token) {
    throw new Error(
      tokenData.error_description || tokenData.error || 'No se pudo completar la conexión con Microsoft.',
    );
  }

  const expiresAt = Date.now() + (tokenData.expires_in || 3600) * 1000 - 60_000;
  await adminDb.collection('msTokens').doc(userId).set(
    {
      encryptedAccessToken: encryptSecret(tokenData.access_token),
      encryptedRefreshToken: tokenData.refresh_token
        ? encryptSecret(tokenData.refresh_token)
        : null,
      expiresAt,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  await adminDb.collection('users').doc(userId).update({
    msConnected: true,
    msSyncWarning: null,
    updatedAt: FieldValue.serverTimestamp(),
  });

  // Start Graph change notifications subscription in the background
  void ensureMicrosoftSubscription(userId, tokenData.access_token).catch(() => {});
}

async function getValidMicrosoftAccessToken(userId: string): Promise<string> {
  const tokenSnap = await adminDb.collection('msTokens').doc(userId).get();
  if (!tokenSnap.exists) {
    throw new MicrosoftNotConnectedError('Primero conecta tu cuenta de Microsoft.');
  }
  const data = tokenSnap.data() || {};
  const encAccess = data['encryptedAccessToken'] as string | undefined;
  const encRefresh = data['encryptedRefreshToken'] as string | undefined;
  const expiresAt = typeof data['expiresAt'] === 'number' ? data['expiresAt'] : 0;

  if (encAccess && expiresAt > Date.now()) {
    return decryptSecret(encAccess);
  }

  if (!encRefresh) {
    throw new Error('Tu sesión de Microsoft venció. Vuelve a conectar tu cuenta.');
  }

  const refreshToken = decryptSecret(encRefresh);
  const refreshResp = await fetch(MS_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      client_id: process.env['MS_CLIENT_ID']?.trim() || '',
      client_secret: process.env['MS_CLIENT_SECRET']?.trim() || '',
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      scope: MS_SCOPE,
    }),
  });

  const refreshData = (await refreshResp.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error_description?: string;
  };

  if (!refreshResp.ok || !refreshData.access_token) {
    throw new Error(
      refreshData.error_description || 'No se pudo renovar el acceso de Microsoft. Reconecta tu cuenta.',
    );
  }

  const nextExpiresAt = Date.now() + (refreshData.expires_in || 3600) * 1000 - 60_000;
  await adminDb.collection('msTokens').doc(userId).update({
    encryptedAccessToken: encryptSecret(refreshData.access_token),
    ...(refreshData.refresh_token
      ? { encryptedRefreshToken: encryptSecret(refreshData.refresh_token) }
      : {}),
    expiresAt: nextExpiresAt,
    updatedAt: FieldValue.serverTimestamp(),
  });

  return refreshData.access_token;
}

async function ensureEisenhowerTodoList(userId: string, accessToken: string): Promise<string> {
  const tokenRef = adminDb.collection('msTokens').doc(userId);
  const tokenSnap = await tokenRef.get();
  const cachedListId = tokenSnap.data()?.['listId'] as string | undefined;

  // Verify cached list still exists
  if (cachedListId) {
    const checkResp = await fetch(`${MS_GRAPH_BASE}/me/todo/lists/${encodeURIComponent(cachedListId)}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (checkResp.ok) {
      return cachedListId;
    }
  }

  // Search existing lists for "Matriz Eisenhower"
  const listsResp = await fetch(`${MS_GRAPH_BASE}/me/todo/lists`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!listsResp.ok) {
    const errText = await listsResp.text();
    throw new Error(`No se pudieron leer tus listas de Microsoft To Do (${listsResp.status}): ${errText.slice(0, 140)}`);
  }

  const listsData = (await listsResp.json()) as {
    value?: Array<{ id: string; displayName?: string }>;
  };

  const existing = (listsData.value || []).find(
    (item) => (item.displayName || '').trim().toLowerCase() === MATRIX_LIST_NAME.toLowerCase(),
  );

  let listId = existing?.id;

  if (!listId) {
    const createResp = await fetch(`${MS_GRAPH_BASE}/me/todo/lists`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayName: MATRIX_LIST_NAME }),
    });
    if (!createResp.ok) {
      const errText = await createResp.text();
      throw new Error(`No se pudo crear la lista "${MATRIX_LIST_NAME}" en Microsoft To Do (${createResp.status}): ${errText.slice(0, 140)}`);
    }
    const created = (await createResp.json()) as { id: string };
    listId = created.id;
  }

  await tokenRef.set({ listId, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return listId;
}

function stripTodoUrgentPrefix(rawTitle: string): string {
  return rawTitle.replace(/^(?:❗\s*)+/u, '').trim();
}

function getTimestampMillis(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'object' && 'toMillis' in val && typeof (val as { toMillis?: unknown }).toMillis === 'function') {
    return (val as { toMillis: () => number }).toMillis();
  }
  if (typeof val === 'object' && 'seconds' in val) {
    return Number((val as { seconds: number }).seconds) * 1000;
  }
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function isPublicHttpsAppUrl(): boolean {
  const appUrl = getAppUrl();
  if (!appUrl.startsWith('https://')) return false;
  if (appUrl.includes('localhost') || appUrl.includes('127.0.0.1') || appUrl.includes('ais-dev-')) {
    return false;
  }
  return true;
}

async function setMsSyncWarning(userId: string, warning: string | null): Promise<void> {
  try {
    await adminDb.collection('users').doc(userId).update({
      msSyncWarning: warning,
      updatedAt: FieldValue.serverTimestamp(),
    });
  } catch {
    // Do not interrupt sync if warning write fails
  }
}

async function recordMsTaskSyncState(params: {
  taskId: string;
  userId: string;
  msTaskId: string;
  date: string;
  title: string;
  completed: boolean;
  msModifiedMs?: number;
  pushedNow?: boolean;
}): Promise<void> {
  const nowMs = Date.now();
  await adminDb.collection('msTaskSync').doc(params.taskId).set(
    {
      taskId: params.taskId,
      userId: params.userId,
      msTaskId: params.msTaskId,
      date: params.date,
      lastKnownTitle: stripTodoUrgentPrefix(params.title),
      lastKnownCompleted: params.completed,
      lastMsModifiedMs: params.msModifiedMs ?? nowMs,
      ...(params.pushedNow
        ? {
            lastPushedAtMs: nowMs,
            lastPushedTitle: stripTodoUrgentPrefix(params.title),
            lastPushedCompleted: params.completed,
          }
        : {}),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
}

async function removeMicrosoftSubscription(userId: string, accessToken?: string): Promise<void> {
  const subRef = adminDb.collection('msSubscriptions').doc(userId);
  const subSnap = await subRef.get();
  if (!subSnap.exists) return;
  const subId = String(subSnap.data()?.['subscriptionId'] || '');
  if (subId && accessToken) {
    await fetch(`${MS_GRAPH_BASE}/subscriptions/${encodeURIComponent(subId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    }).catch(() => {});
  }
  await subRef.delete().catch(() => {});
}

export async function disconnectMicrosoftAccount(userId: string): Promise<void> {
  try {
    const accessToken = await getValidMicrosoftAccessToken(userId);
    await removeMicrosoftSubscription(userId, accessToken);
  } catch {
    await adminDb.collection('msSubscriptions').doc(userId).delete().catch(() => {});
  }
  await adminDb.collection('msTokens').doc(userId).delete().catch(() => {});
  // Keep user's Matrix tasks intact! Only clear connection flag & warning.
  await adminDb.collection('users').doc(userId).update({
    msConnected: false,
    msAccountEmail: null,
    msSyncWarning: null,
    updatedAt: FieldValue.serverTimestamp(),
  });
}

export interface MsExportResult {
  exportedCount: number;
  updatedCount: number;
  skippedCount: number;
  totalPending: number;
  listName: string;
}

function buildMsTodoTaskPayload(
  rawTitle: string,
  quadrant: QuadrantKey,
  completed?: boolean,
): {
  title: string;
  importance: 'high' | 'normal';
  status?: 'completed' | 'notStarted';
} {
  // Never store ❗ in the app/Firestore; only apply it in Microsoft To Do for urgent tasks
  const cleanTitle = stripTodoUrgentPrefix(rawTitle);
  const isUrgent = quadrant === 'q1' || quadrant === 'q3';
  const isImportant = quadrant === 'q1' || quadrant === 'q2';

  const title = isUrgent ? `❗ ${cleanTitle}` : cleanTitle;
  const importance: 'high' | 'normal' = isImportant ? 'high' : 'normal';

  if (completed === undefined) {
    return { title, importance };
  }
  return {
    title,
    importance,
    status: completed ? 'completed' : 'notStarted',
  };
}

export async function ensureMicrosoftSubscription(
  userId: string,
  existingAccessToken?: string,
  existingListId?: string,
): Promise<{ active: boolean; subscriptionId?: string; skippedReason?: string }> {
  if (!isMicrosoftConfigured()) {
    return { active: false, skippedReason: 'not_configured' };
  }
  if (!isPublicHttpsAppUrl()) {
    return { active: false, skippedReason: 'preview_or_non_https' };
  }

  try {
    const accessToken = existingAccessToken || (await getValidMicrosoftAccessToken(userId));
    const listId = existingListId || (await ensureEisenhowerTodoList(userId, accessToken));
    const subRef = adminDb.collection('msSubscriptions').doc(userId);
    const subSnap = await subRef.get();
    const webhookUrl = `${getAppUrl()}/api/ms/webhook`;
    const nowMs = Date.now();
    const desiredExpirationIso = new Date(nowMs + 48 * 60 * 60 * 1000).toISOString();

    if (subSnap.exists) {
      const subData = subSnap.data() || {};
      const subId = String(subData['subscriptionId'] || '');
      const expMs = Date.parse(String(subData['expirationDateTime'] || ''));
      const subListId = String(subData['listId'] || '');
      const subWebhookUrl = String(subData['notificationUrl'] || '');

      const subChangeType = String(subData['changeType'] || '');

      // Already valid for > 24h on same list, webhook URL, and changeType
      if (
        subId &&
        subListId === listId &&
        subWebhookUrl === webhookUrl &&
        subChangeType === 'created,updated,deleted' &&
        !Number.isNaN(expMs) &&
        expMs - nowMs > 24 * 60 * 60 * 1000
      ) {
        return { active: true, subscriptionId: subId };
      }

      // Renew existing subscription if same list, webhook URL, and changeType
      if (
        subId &&
        subListId === listId &&
        subWebhookUrl === webhookUrl &&
        subChangeType === 'created,updated,deleted'
      ) {
        const renewResp = await fetch(`${MS_GRAPH_BASE}/subscriptions/${encodeURIComponent(subId)}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ expirationDateTime: desiredExpirationIso }),
        });
        if (renewResp.ok) {
          const renewed = (await renewResp.json()) as { expirationDateTime?: string };
          await subRef.update({
            expirationDateTime: renewed.expirationDateTime || desiredExpirationIso,
            updatedAt: FieldValue.serverTimestamp(),
          });
          return { active: true, subscriptionId: subId };
        }
      }
    }

    // Create a fresh subscription (created,updated,deleted so new To Do tasks also sync silently)
    const rawClientState = crypto.randomBytes(24).toString('hex');
    const clientStateHash = sha256Hex(rawClientState);

    const createResp = await fetch(`${MS_GRAPH_BASE}/subscriptions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        changeType: 'created,updated,deleted',
        notificationUrl: webhookUrl,
        lifecycleNotificationUrl: webhookUrl,
        resource: `me/todo/lists/${listId}/tasks`,
        expirationDateTime: desiredExpirationIso,
        clientState: rawClientState,
      }),
    });

    if (!createResp.ok) {
      const errText = await createResp.text();
      console.warn('MS Graph subscription creation failed:', createResp.status, errText.slice(0, 200));
      return { active: false, skippedReason: `graph_${createResp.status}` };
    }

    const created = (await createResp.json()) as { id: string; expirationDateTime?: string };
    await subRef.set({
      userId,
      subscriptionId: created.id,
      listId,
      notificationUrl: webhookUrl,
      changeType: 'created,updated,deleted',
      clientStateHash,
      expirationDateTime: created.expirationDateTime || desiredExpirationIso,
      updatedAt: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
    });
    return { active: true, subscriptionId: created.id };
  } catch (err) {
    console.warn('ensureMicrosoftSubscription error:', err instanceof Error ? err.message : err);
    return { active: false, skippedReason: 'error' };
  }
}

export async function renewExpiringMicrosoftSubscriptions(): Promise<{
  checked: number;
  renewed: number;
  failed: number;
}> {
  const snap = await adminDb.collection('msSubscriptions').limit(200).get();
  let checked = 0;
  let renewed = 0;
  let failed = 0;

  for (const docSnap of snap.docs) {
    checked += 1;
    const data = docSnap.data();
    const userId = String(data['userId'] || docSnap.id);
    const expMs = Date.parse(String(data['expirationDateTime'] || ''));
    if (!Number.isNaN(expMs) && expMs - Date.now() > 24 * 60 * 60 * 1000) {
      continue;
    }
    const res = await ensureMicrosoftSubscription(userId);
    if (res.active) renewed += 1;
    else failed += 1;
  }
  return { checked, renewed, failed };
}

export async function handleMicrosoftGraphNotifications(body: unknown): Promise<void> {
  const payload = body as {
    value?: Array<{
      subscriptionId?: string;
      clientState?: string;
      changeType?: string;
      lifecycleEvent?: string;
    }>;
  };
  const items = Array.isArray(payload?.value) ? payload.value : [];
  if (items.length === 0) return;

  const usersToSync = new Set<string>();
  const usersToRenew = new Set<string>();

  for (const item of items) {
    const subId = typeof item.subscriptionId === 'string' ? item.subscriptionId.trim() : '';
    const clientState = typeof item.clientState === 'string' ? item.clientState : '';
    if (!subId || !clientState) continue;

    const subSnap = await adminDb
      .collection('msSubscriptions')
      .where('subscriptionId', '==', subId)
      .limit(1)
      .get();
    if (subSnap.empty) continue;

    const subData = subSnap.docs[0].data();
    const expectedHash = String(subData?.['clientStateHash'] || '');
    const actualHash = sha256Hex(clientState);
    if (!expectedHash) continue;

    const expectedBuf = Buffer.from(expectedHash, 'utf8');
    const actualBuf = Buffer.from(actualHash, 'utf8');
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      console.warn('Rejected MS Graph webhook notification due to invalid clientState.');
      continue;
    }

    const userId = String(subData?.['userId'] || '');
    if (!userId) continue;

    if (
      item.lifecycleEvent === 'reauthorizationRequired' ||
      item.lifecycleEvent === 'subscriptionRemoved'
    ) {
      usersToRenew.add(userId);
    } else {
      usersToSync.add(userId);
    }
  }

  for (const userId of usersToRenew) {
    await ensureMicrosoftSubscription(userId).catch(() => {});
  }

  const todayMx = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Mexico_City',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

  for (const userId of usersToSync) {
    await syncChangesFromMicrosoft(userId, todayMx).catch(() => {});
  }
}

export async function exportTasksToMicrosoftToDo(
  userId: string,
  date: string,
): Promise<MsExportResult> {
  if (!isMicrosoftConfigured()) {
    throw new Error('Falta configurar las credenciales de Microsoft To Do en el servidor.');
  }

  const accessToken = await getValidMicrosoftAccessToken(userId);
  const listId = await ensureEisenhowerTodoList(userId, accessToken);

  const tasksSnap = await adminDb
    .collection('tasks')
    .where('userId', '==', userId)
    .where('date', '==', date)
    .get();

  const tasks = tasksSnap.docs
    .map((d) => ({
      id: d.id,
      ref: d.ref,
      title: String(d.data()['title'] || ''),
      quadrant: (d.data()['quadrant'] as QuadrantKey) || 'q4',
      completed: Boolean(d.data()['completed']),
      msTaskId: String(d.data()['msTaskId'] || ''),
    }))
    .filter((t) => !t.completed || Boolean(t.msTaskId));

  // Order strictly in Eisenhower matrix order (q1 -> q2 -> q3 -> q4)
  tasks.sort((a, b) => QUADRANT_ORDER.indexOf(a.quadrant) - QUADRANT_ORDER.indexOf(b.quadrant));

  let exportedCount = 0;
  let updatedCount = 0;

  for (const task of tasks) {
    if (task.msTaskId) {
      const patchPayload = {
        ...buildMsTodoTaskPayload(task.title, task.quadrant, task.completed),
        body: { contentType: 'text', content: '' },
      };

      const patchResp = await fetch(
        `${MS_GRAPH_BASE}/me/todo/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(task.msTaskId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(patchPayload),
        },
      );

      if (patchResp.ok) {
        const updatedRemote = (await patchResp.json()) as { lastModifiedDateTime?: string };
        await recordMsTaskSyncState({
          taskId: task.id,
          userId,
          msTaskId: task.msTaskId,
          date,
          title: task.title,
          completed: task.completed,
          msModifiedMs: getTimestampMillis(updatedRemote.lastModifiedDateTime) || Date.now(),
          pushedNow: true,
        });
        updatedCount += 1;
        continue;
      }

      // If the task was deleted in Microsoft To Do, clear old ID and re-create only if still pending
      if (patchResp.status === 404) {
        if (task.completed) {
          await task.ref.update({
            msTaskId: '',
            updatedAt: FieldValue.serverTimestamp(),
          });
          await adminDb.collection('msTaskSync').doc(task.id).delete().catch(() => {});
          continue;
        }
      } else {
        const errText = await patchResp.text();
        throw new Error(
          `Microsoft To Do devolvió error (${patchResp.status}) al actualizar "${task.title}": ${errText.slice(0, 120)}`,
        );
      }
    }

    if (task.completed) {
      continue;
    }

    const createPayload = buildMsTodoTaskPayload(task.title, task.quadrant);

    const createTaskResp = await fetch(
      `${MS_GRAPH_BASE}/me/todo/lists/${encodeURIComponent(listId)}/tasks`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(createPayload),
      },
    );

    if (!createTaskResp.ok) {
      const errText = await createTaskResp.text();
      throw new Error(
        `Microsoft To Do devolvió error (${createTaskResp.status}) al crear "${task.title}": ${errText.slice(0, 120)}`,
      );
    }

    const createdTask = (await createTaskResp.json()) as {
      id: string;
      lastModifiedDateTime?: string;
    };
    await task.ref.update({
      msTaskId: createdTask.id,
      updatedAt: FieldValue.serverTimestamp(),
    });
    await recordMsTaskSyncState({
      taskId: task.id,
      userId,
      msTaskId: createdTask.id,
      date,
      title: task.title,
      completed: task.completed,
      msModifiedMs: getTimestampMillis(createdTask.lastModifiedDateTime) || Date.now(),
      pushedNow: true,
    });
    exportedCount += 1;
  }

  await setMsSyncWarning(userId, null);
  await ensureMicrosoftSubscription(userId, accessToken, listId).catch(() => {});

  return {
    exportedCount,
    updatedCount,
    skippedCount: 0,
    totalPending: tasks.length,
    listName: MATRIX_LIST_NAME,
  };
}

export async function syncSingleTaskToMicrosoft(
  userId: string,
  taskId: string,
  overrides?: { title?: string; quadrant?: QuadrantKey; completed?: boolean; refreshOnly?: boolean },
): Promise<{ synced: boolean }> {
  const taskSnap = await adminDb.collection('tasks').doc(taskId).get();
  if (!taskSnap.exists || taskSnap.data()?.['userId'] !== userId) {
    return { synced: false };
  }

  const taskData = taskSnap.data() || {};
  const date = String(taskData['date'] || '');
  const msTaskId = String(taskData['msTaskId'] || '');
  const cleanTitle = stripTodoUrgentPrefix(
    overrides?.title !== undefined ? overrides.title : String(taskData['title'] || ''),
  );
  const rawQ = (overrides?.quadrant || taskData['quadrant'] || 'q4') as QuadrantKey;
  const quadrant: QuadrantKey = QUADRANT_ORDER.includes(rawQ) ? rawQ : 'q4';
  const completed =
    overrides?.completed !== undefined ? overrides.completed : Boolean(taskData['completed']);

  // Always silently refresh Telegram's latest /tareas & /hoy messages for this date
  if (date) {
    await triggerSilentTelegramRefresh(userId, date);
  }

  if (overrides?.refreshOnly || !isMicrosoftConfigured() || !msTaskId) {
    return { synced: false };
  }

  const tokenSnap = await adminDb.collection('msTokens').doc(userId).get();
  if (!tokenSnap.exists) {
    return { synced: false };
  }

  try {
    const accessToken = await getValidMicrosoftAccessToken(userId);
    const listId = await ensureEisenhowerTodoList(userId, accessToken);
    const patchPayload = buildMsTodoTaskPayload(cleanTitle, quadrant, completed);

    const patchResp = await fetch(
      `${MS_GRAPH_BASE}/me/todo/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(msTaskId)}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(patchPayload),
      },
    );

    if (patchResp.status === 404) {
      await taskSnap.ref.update({
        msTaskId: '',
        updatedAt: FieldValue.serverTimestamp(),
      });
      await adminDb.collection('msTaskSync').doc(taskId).delete().catch(() => {});
      return { synced: false };
    }

    if (!patchResp.ok) {
      const errText = await patchResp.text();
      await setMsSyncWarning(
        userId,
        'No se pudo actualizar una actividad en Microsoft To Do. Revisa tu conexión e intenta de nuevo.',
      );
      throw new Error(
        `No se pudo sincronizar la actividad en Microsoft To Do (${patchResp.status}): ${errText.slice(0, 120)}`,
      );
    }

    const updatedRemote = (await patchResp.json()) as { lastModifiedDateTime?: string };
    await recordMsTaskSyncState({
      taskId,
      userId,
      msTaskId,
      date,
      title: cleanTitle,
      completed,
      msModifiedMs: getTimestampMillis(updatedRemote.lastModifiedDateTime) || Date.now(),
      pushedNow: true,
    });
    await setMsSyncWarning(userId, null);
    return { synced: true };
  } catch (err) {
    console.warn('syncSingleTaskToMicrosoft error:', err instanceof Error ? err.message : err);
    throw err;
  }
}

export async function syncSingleTaskCompletionToMicrosoft(
  userId: string,
  taskId: string,
  completed: boolean,
): Promise<{ synced: boolean }> {
  return syncSingleTaskToMicrosoft(userId, taskId, { completed });
}

export async function deleteTaskEverywhere(
  userId: string,
  taskId: string,
): Promise<{ deleted: boolean; deletedFromMicrosoft: boolean; date: string }> {
  const taskRef = adminDb.collection('tasks').doc(taskId);
  const taskSnap = await taskRef.get();
  if (!taskSnap.exists) {
    return { deleted: false, deletedFromMicrosoft: false, date: '' };
  }
  const data = taskSnap.data() || {};
  if (String(data['userId'] || '') !== userId) {
    throw new Error('No tienes permiso para eliminar esta actividad.');
  }

  const msTaskId = String(data['msTaskId'] || '');
  const date = String(data['date'] || '');
  let deletedFromMicrosoft = false;

  if (msTaskId && isMicrosoftConfigured()) {
    const tokenSnap = await adminDb.collection('msTokens').doc(userId).get();
    if (tokenSnap.exists) {
      try {
        const accessToken = await getValidMicrosoftAccessToken(userId);
        const listId = await ensureEisenhowerTodoList(userId, accessToken);
        const delResp = await fetch(
          `${MS_GRAPH_BASE}/me/todo/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(msTaskId)}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${accessToken}` },
          },
        );
        if (delResp.ok || delResp.status === 404) {
          deletedFromMicrosoft = true;
        } else {
          await setMsSyncWarning(
            userId,
            'No se pudo eliminar una actividad en Microsoft To Do. Revisa tu conexión.',
          );
        }
      } catch {
        await setMsSyncWarning(
          userId,
          'No se pudo conectar con Microsoft To Do para eliminar una actividad.',
        );
      }
    }
  }

  await taskRef.delete();
  await adminDb.collection('msTaskSync').doc(taskId).delete().catch(() => {});

  if (date) {
    await triggerSilentTelegramRefresh(userId, date);
  }

  return { deleted: true, deletedFromMicrosoft, date };
}

interface RemoteGraphTask {
  id: string;
  title?: string;
  status?: string;
  importance?: string;
  lastModifiedDateTime?: string;
}

/**
 * Classifies a Microsoft To Do task from its marks without storing "❗" in Firestore/app/Telegram:
 * - "❗" + importance "high" (star) => q1 (Urgente e importante)
 * - No "❗" + importance "high" (star) => q2 (No urgente pero importante)
 * - "❗" + importance normal => q3 (Urgente, no importante)
 * - No "❗" + importance normal => q4 (No urgente y no importante)
 */
export function classifyFromTodoMarks(
  rawTitle: string,
  importance?: string,
): { title: string; quadrant: QuadrantKey } {
  const trimmedStart = (rawTitle || '').trimStart();
  const hasUrgentMark = trimmedStart.startsWith('❗');
  const isImportant = (importance || '').toLowerCase() === 'high';
  const title = stripTodoUrgentPrefix(rawTitle).slice(0, 300);

  let quadrant: QuadrantKey = 'q4';
  if (hasUrgentMark && isImportant) quadrant = 'q1';
  else if (!hasUrgentMark && isImportant) quadrant = 'q2';
  else if (hasUrgentMark && !isImportant) quadrant = 'q3';

  return { title, quadrant };
}

function getMexicoCityTodayIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Mexico_City',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export async function syncChangesFromMicrosoft(
  userId: string,
  date: string,
): Promise<{
  synced: boolean;
  updatedCount: number;
  deletedCount: number;
  importedCount: number;
  pushedCount: number;
  warning?: string | null;
}> {
  if (!isMicrosoftConfigured()) {
    return { synced: false, updatedCount: 0, deletedCount: 0, importedCount: 0, pushedCount: 0 };
  }

  const tokenSnap = await adminDb.collection('msTokens').doc(userId).get();
  if (!tokenSnap.exists) {
    // Disconnected: NEVER touch or delete Matrix tasks
    return { synced: false, updatedCount: 0, deletedCount: 0, importedCount: 0, pushedCount: 0 };
  }

  // Load ALL user tasks that already carry an msTaskId (across ALL dates) to prevent duplicate imports
  const allUserTasksSnap = await adminDb
    .collection('tasks')
    .where('userId', '==', userId)
    .get();

  const allKnownMsTaskIds = new Set<string>();
  const linkedTasks: Array<{
    id: string;
    ref: FirebaseFirestore.DocumentReference;
    title: string;
    quadrant: QuadrantKey;
    completed: boolean;
    msTaskId: string;
    updatedAtMs: number;
  }> = [];

  for (const d of allUserTasksSnap.docs) {
    const data = d.data();
    const msTaskId = String(data['msTaskId'] || '');
    if (!msTaskId) continue;
    allKnownMsTaskIds.add(msTaskId);
    if (String(data['date'] || '') === date) {
      linkedTasks.push({
        id: d.id,
        ref: d.ref,
        title: stripTodoUrgentPrefix(String(data['title'] || '')),
        quadrant: (data['quadrant'] as QuadrantKey) || 'q4',
        completed: Boolean(data['completed']),
        msTaskId,
        updatedAtMs: getTimestampMillis(data['updatedAt']),
      });
    }
  }

  let accessToken: string;
  let cachedListId = String(tokenSnap.data()?.['listId'] || '');
  try {
    accessToken = await getValidMicrosoftAccessToken(userId);
  } catch {
    const warn =
      'No se pudo conectar con Microsoft To Do. Tus actividades de la matriz están a salvo; vuelve a conectar tu cuenta si persiste.';
    await setMsSyncWarning(userId, warn);
    return { synced: false, updatedCount: 0, deletedCount: 0, importedCount: 0, pushedCount: 0, warning: warn };
  }

  // SAFETY: Verify the exact cached list still exists BEFORE doing any deletes!
  if (!cachedListId) {
    try {
      cachedListId = await ensureEisenhowerTodoList(userId, accessToken);
    } catch {
      const warn = 'No se encontró tu lista "Matriz Eisenhower" en Microsoft To Do. No se borró nada de tu matriz.';
      await setMsSyncWarning(userId, warn);
      return { synced: false, updatedCount: 0, deletedCount: 0, importedCount: 0, pushedCount: 0, warning: warn };
    }
  } else {
    try {
      const listCheck = await fetch(
        `${MS_GRAPH_BASE}/me/todo/lists/${encodeURIComponent(cachedListId)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (listCheck.status === 404) {
        const warn =
          'La lista "Matriz Eisenhower" ya no existe en Microsoft To Do. Por seguridad no se borró ninguna actividad de tu matriz.';
        await setMsSyncWarning(userId, warn);
        return { synced: false, updatedCount: 0, deletedCount: 0, importedCount: 0, pushedCount: 0, warning: warn };
      }
      if (!listCheck.ok) {
        const warn =
          'No se pudo verificar tu lista en Microsoft To Do. Por seguridad no se borró nada de tu matriz.';
        await setMsSyncWarning(userId, warn);
        return { synced: false, updatedCount: 0, deletedCount: 0, importedCount: 0, pushedCount: 0, warning: warn };
      }
    } catch {
      const warn =
        'Falló la conexión con Microsoft To Do. Por seguridad no se borró nada de tu matriz.';
      await setMsSyncWarning(userId, warn);
      return { synced: false, updatedCount: 0, deletedCount: 0, importedCount: 0, pushedCount: 0, warning: warn };
    }
  }

  // Ensure Graph subscription stays renewed silently (and upgraded to created,updated,deleted)
  void ensureMicrosoftSubscription(userId, accessToken, cachedListId).catch(() => {});

  const remoteById = new Map<string, RemoteGraphTask>();
  let nextUrl: string | null =
    `${MS_GRAPH_BASE}/me/todo/lists/${encodeURIComponent(cachedListId)}/tasks?$top=200&$select=id,title,status,importance,lastModifiedDateTime`;

  let pageCount = 0;
  let fetchedAllPages = true;
  while (nextUrl && pageCount < 10) {
    pageCount += 1;
    let resp: Response;
    try {
      resp = await fetch(nextUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    } catch {
      const warn = 'Falló la conexión al leer Microsoft To Do. No se borró nada de tu matriz.';
      await setMsSyncWarning(userId, warn);
      return { synced: false, updatedCount: 0, deletedCount: 0, importedCount: 0, pushedCount: 0, warning: warn };
    }
    if (!resp.ok) {
      const warn = `Microsoft To Do devolvió error (${resp.status}) al sincronizar. No se borró nada de tu matriz.`;
      await setMsSyncWarning(userId, warn);
      return { synced: false, updatedCount: 0, deletedCount: 0, importedCount: 0, pushedCount: 0, warning: warn };
    }
    const payload = (await resp.json()) as {
      value?: RemoteGraphTask[];
      '@odata.nextLink'?: string;
    };
    for (const item of payload.value || []) {
      if (item.id) {
        remoteById.set(item.id, item);
      }
    }
    const candidateNext = payload['@odata.nextLink'];
    if (typeof candidateNext === 'string' && candidateNext.startsWith('https://graph.microsoft.com/')) {
      nextUrl = candidateNext;
    } else {
      nextUrl = null;
    }
  }
  if (nextUrl !== null) {
    fetchedAllPages = false;
  }

  // Load sync tracking docs for loop prevention & last-write-wins
  const syncSnaps = await Promise.all(
    linkedTasks.map((t) => adminDb.collection('msTaskSync').doc(t.id).get()),
  );
  const syncByTaskId = new Map<string, FirebaseFirestore.DocumentData>();
  syncSnaps.forEach((s) => {
    if (s.exists) syncByTaskId.set(s.id, s.data() || {});
  });

  const batch = adminDb.batch();
  let updatedCount = 0;
  let deletedCount = 0;
  let importedCount = 0;
  let pushedCount = 0;

  // 1. Reconcile already-linked tasks for this date (edits, completions, double-verified deletes)
  for (const task of linkedTasks) {
    const remote = remoteById.get(task.msTaskId);
    const syncState = syncByTaskId.get(task.id) || {};

    if (!remote) {
      // SAFETY: only delete if we fetched every page AND a direct GET confirms HTTP 404
      if (!fetchedAllPages) continue;
      let confirmStatus = 0;
      try {
        const directResp = await fetch(
          `${MS_GRAPH_BASE}/me/todo/lists/${encodeURIComponent(cachedListId)}/tasks/${encodeURIComponent(task.msTaskId)}`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        confirmStatus = directResp.status;
      } catch {
        continue;
      }
      if (confirmStatus === 404) {
        batch.delete(task.ref);
        batch.delete(adminDb.collection('msTaskSync').doc(task.id));
        deletedCount += 1;
      }
      continue;
    }

    const remoteCleanTitle = stripTodoUrgentPrefix(String(remote.title || ''));
    const remoteCompleted = remote.status === 'completed';
    const remoteModifiedMs = getTimestampMillis(remote.lastModifiedDateTime);

    const titleDiffers = Boolean(remoteCleanTitle) && remoteCleanTitle !== task.title;
    const statusDiffers = remoteCompleted !== task.completed;

    if (!titleDiffers && !statusDiffers) {
      continue;
    }

    // Anti-loop echo guard: ignore if this matches our own very recent push
    const lastPushedAtMs = typeof syncState['lastPushedAtMs'] === 'number' ? syncState['lastPushedAtMs'] : 0;
    const lastPushedTitle = String(syncState['lastPushedTitle'] || '');
    const lastPushedCompleted = Boolean(syncState['lastPushedCompleted']);
    if (
      remoteCleanTitle === lastPushedTitle &&
      remoteCompleted === lastPushedCompleted &&
      Math.abs(Date.now() - lastPushedAtMs) < 10_000
    ) {
      continue;
    }

    // Last-write-wins: compare remote lastModifiedDateTime vs local updatedAt
    const remoteIsNewer = remoteModifiedMs >= task.updatedAtMs - 1000;

    if (remoteIsNewer) {
      const updates: Record<string, unknown> = {
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (titleDiffers) {
        updates['title'] = remoteCleanTitle.slice(0, 300);
      }
      if (statusDiffers) {
        updates['completed'] = remoteCompleted;
      }
      batch.update(task.ref, updates);
      batch.set(
        adminDb.collection('msTaskSync').doc(task.id),
        {
          taskId: task.id,
          userId,
          msTaskId: task.msTaskId,
          date,
          lastKnownTitle: titleDiffers ? remoteCleanTitle : task.title,
          lastKnownCompleted: remoteCompleted,
          lastMsModifiedMs: remoteModifiedMs || Date.now(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      updatedCount += 1;
    } else {
      // Local change is newer -> push local state to Microsoft To Do
      const pushPayload = buildMsTodoTaskPayload(task.title, task.quadrant, task.completed);
      const pushResp = await fetch(
        `${MS_GRAPH_BASE}/me/todo/lists/${encodeURIComponent(cachedListId)}/tasks/${encodeURIComponent(task.msTaskId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(pushPayload),
        },
      ).catch(() => null);

      if (pushResp && pushResp.ok) {
        const pushedRemote = (await pushResp.json()) as { lastModifiedDateTime?: string };
        await recordMsTaskSyncState({
          taskId: task.id,
          userId,
          msTaskId: task.msTaskId,
          date,
          title: task.title,
          completed: task.completed,
          msModifiedMs: getTimestampMillis(pushedRemote.lastModifiedDateTime) || Date.now(),
          pushedNow: true,
        });
        pushedCount += 1;
      }
    }
  }

  if (updatedCount > 0 || deletedCount > 0) {
    await batch.commit();
  }

  // 2. Import NEW tasks created directly inside the "Matriz Eisenhower" list in Microsoft To Do
  // Always placed in today's Matrix without duplicates (atomic check using deterministic doc ID)
  const todayMx = getMexicoCityTodayIso();
  let importedForDate = false;
  for (const remote of remoteById.values()) {
    if (!remote.id || allKnownMsTaskIds.has(remote.id)) continue;

    const { title, quadrant } = classifyFromTodoMarks(String(remote.title || ''), remote.importance);
    if (!title) continue;

    const deterministicTaskId = `ms_${sha256Hex(`${userId}:${remote.id}`).slice(0, 24)}`;
    const taskRef = adminDb.collection('tasks').doc(deterministicTaskId);
    const syncRef = adminDb.collection('msTaskSync').doc(deterministicTaskId);
    const completed = remote.status === 'completed';
    const remoteModifiedMs = getTimestampMillis(remote.lastModifiedDateTime) || Date.now();

    const createdNow = await adminDb.runTransaction(async (tx) => {
      const existingSnap = await tx.get(taskRef);
      if (existingSnap.exists) {
        return false;
      }
      tx.set(taskRef, {
        userId,
        title,
        quadrant,
        date: todayMx,
        completed,
        source: 'manual',
        batchId: '',
        msTaskId: remote.id,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      tx.set(syncRef, {
        taskId: deterministicTaskId,
        userId,
        msTaskId: remote.id,
        date: todayMx,
        lastKnownTitle: title,
        lastKnownCompleted: completed,
        lastMsModifiedMs: remoteModifiedMs,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return true;
    });

    if (createdNow) {
      allKnownMsTaskIds.add(remote.id);
      importedCount += 1;
      importedForDate = true;
    }
  }

  // Refresh Telegram silently for any affected date (0 tokens, edits existing /tareas & /hoy)
  if (updatedCount > 0 || deletedCount > 0) {
    await triggerSilentTelegramRefresh(userId, date);
  }
  if (importedForDate && todayMx !== date) {
    await triggerSilentTelegramRefresh(userId, todayMx);
  } else if (importedForDate && updatedCount === 0 && deletedCount === 0) {
    await triggerSilentTelegramRefresh(userId, todayMx);
  }

  await setMsSyncWarning(userId, null);
  return { synced: true, updatedCount, deletedCount, importedCount, pushedCount, warning: null };
}

export async function syncCompletedTasksFromMicrosoft(
  userId: string,
  date: string,
): Promise<{ synced: boolean; updatedCount: number; deletedCount: number; importedCount: number }> {
  const res = await syncChangesFromMicrosoft(userId, date);
  return {
    synced: res.synced,
    updatedCount: res.updatedCount,
    deletedCount: res.deletedCount,
    importedCount: res.importedCount,
  };
}

export function renderMsOAuthCallbackHtml(success: boolean, errorMessage?: string): string {
  const payload = success
    ? { type: 'MS_OAUTH_SUCCESS' }
    : { type: 'MS_OAUTH_ERROR', error: errorMessage || 'No se pudo conectar Microsoft To Do.' };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const statusText = success
    ? 'Cuenta de Microsoft conectada. Esta ventana se cerrará automáticamente.'
    : 'No se pudo completar la conexión. Puedes cerrar esta ventana e intentar de nuevo.';

  return `<!doctype html>
<html lang="es-MX">
  <head>
    <meta charset="utf-8" />
    <title>Microsoft To Do - Matriz Eisenhower</title>
    <style>
      body { background: #000000; color: #FFFFFF; font-family: Arial, Helvetica, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; text-align: center; }
      .box { background: #141414; border: 2px solid #E5172B; border-radius: 15px; padding: 25px; max-width: 420px; }
    </style>
  </head>
  <body>
    <div class="box">
      <p>${statusText}</p>
    </div>
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        } else {
          window.location.href = '/?section=microsoft';
        }
      })();
    </script>
  </body>
</html>`;
}
