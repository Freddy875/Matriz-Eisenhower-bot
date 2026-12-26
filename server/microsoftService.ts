import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebaseAdmin.ts';
import { encryptSecret, decryptSecret, isEncryptionConfigured } from './crypto.ts';
import { QUADRANT_ORDER, type QuadrantKey } from '../src/config/tokens.ts';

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
    updatedAt: FieldValue.serverTimestamp(),
  });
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

export async function disconnectMicrosoftAccount(userId: string): Promise<void> {
  await adminDb.collection('msTokens').doc(userId).delete();
  await adminDb.collection('users').doc(userId).update({
    msConnected: false,
    msAccountEmail: null,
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
  const cleanTitle = rawTitle.replace(/^❗\s*/u, '').trim();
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

    const createdTask = (await createTaskResp.json()) as { id: string };
    await task.ref.update({
      msTaskId: createdTask.id,
      updatedAt: FieldValue.serverTimestamp(),
    });
    exportedCount += 1;
  }

  return {
    exportedCount,
    updatedCount,
    skippedCount: 0,
    totalPending: tasks.length,
    listName: MATRIX_LIST_NAME,
  };
}

export async function syncSingleTaskCompletionToMicrosoft(
  userId: string,
  taskId: string,
  completed: boolean,
): Promise<{ synced: boolean }> {
  if (!isMicrosoftConfigured()) return { synced: false };

  const taskSnap = await adminDb.collection('tasks').doc(taskId).get();
  if (!taskSnap.exists || taskSnap.data()?.['userId'] !== userId) {
    return { synced: false };
  }

  const msTaskId = String(taskSnap.data()?.['msTaskId'] || '');
  if (!msTaskId) {
    return { synced: false };
  }

  const tokenSnap = await adminDb.collection('msTokens').doc(userId).get();
  if (!tokenSnap.exists) {
    return { synced: false };
  }

  const accessToken = await getValidMicrosoftAccessToken(userId);
  const listId = await ensureEisenhowerTodoList(userId, accessToken);

  const patchResp = await fetch(
    `${MS_GRAPH_BASE}/me/todo/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(msTaskId)}`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        status: completed ? 'completed' : 'notStarted',
      }),
    },
  );

  if (patchResp.status === 404) {
    await taskSnap.ref.update({
      msTaskId: '',
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { synced: false };
  }

  if (!patchResp.ok) {
    const errText = await patchResp.text();
    throw new Error(`No se pudo sincronizar el estado en Microsoft To Do (${patchResp.status}): ${errText.slice(0, 120)}`);
  }

  return { synced: true };
}

export async function syncCompletedTasksFromMicrosoft(
  userId: string,
  date: string,
): Promise<{ synced: boolean; updatedCount: number }> {
  if (!isMicrosoftConfigured()) return { synced: false, updatedCount: 0 };

  const tokenSnap = await adminDb.collection('msTokens').doc(userId).get();
  if (!tokenSnap.exists) {
    return { synced: false, updatedCount: 0 };
  }

  const tasksSnap = await adminDb
    .collection('tasks')
    .where('userId', '==', userId)
    .where('date', '==', date)
    .get();

  const linkedTasks = tasksSnap.docs
    .map((d) => ({
      ref: d.ref,
      completed: Boolean(d.data()['completed']),
      msTaskId: String(d.data()['msTaskId'] || ''),
    }))
    .filter((t) => Boolean(t.msTaskId));

  if (linkedTasks.length === 0) {
    return { synced: true, updatedCount: 0 };
  }

  const accessToken = await getValidMicrosoftAccessToken(userId);
  const listId = await ensureEisenhowerTodoList(userId, accessToken);

  const remoteStatusById = new Map<string, string>();
  let nextUrl: string | null =
    `${MS_GRAPH_BASE}/me/todo/lists/${encodeURIComponent(listId)}/tasks?$top=200&$select=id,status`;

  let pageCount = 0;
  while (nextUrl && pageCount < 5) {
    pageCount += 1;
    const resp = await fetch(nextUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!resp.ok) {
      return { synced: false, updatedCount: 0 };
    }
    const payload = (await resp.json()) as {
      value?: Array<{ id?: string; status?: string }>;
      '@odata.nextLink'?: string;
    };
    for (const item of payload.value || []) {
      if (item.id && typeof item.status === 'string') {
        remoteStatusById.set(item.id, item.status);
      }
    }
    const candidateNext = payload['@odata.nextLink'];
    nextUrl =
      typeof candidateNext === 'string' && candidateNext.startsWith('https://graph.microsoft.com/')
        ? candidateNext
        : null;
  }

  const batch = adminDb.batch();
  let updatedCount = 0;

  for (const task of linkedTasks) {
    const remoteStatus = remoteStatusById.get(task.msTaskId);
    if (!remoteStatus) continue;
    const remoteCompleted = remoteStatus === 'completed';
    if (remoteCompleted !== task.completed) {
      batch.update(task.ref, {
        completed: remoteCompleted,
        updatedAt: FieldValue.serverTimestamp(),
      });
      updatedCount += 1;
    }
  }

  if (updatedCount > 0) {
    await batch.commit();
  }

  return { synced: true, updatedCount };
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
