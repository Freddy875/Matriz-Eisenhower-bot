import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import { createServer as createViteServer } from 'vite';
import { FieldValue } from 'firebase-admin/firestore';
import {
  adminDb,
  ensureUserProfile,
  getConfiguredAdminEmail,
  isFirestorePermissionError,
  requireAdmin,
  requireFirebaseAuth,
  type AuthenticatedRequest,
} from './server/firebaseAdmin.ts';
import {
  buildTokenSnapshot,
  checkTokensBeforeAction,
  deductTokensAfterSuccess,
} from './server/tokensService.ts';
import {
  classifyActivities,
  formatClassifiedSummaryText,
  generateSpeechWav,
  isGeminiConfigured,
  transcribeAudioWithGemini,
} from './server/geminiService.ts';
import {
  MS_STATE_COOKIE_NAME,
  consumeMicrosoftState,
  createMicrosoftAuthUrl,
  deleteTaskEverywhere,
  disconnectMicrosoftAccount,
  exchangeMicrosoftCodeAndSave,
  exportTasksToMicrosoftToDo,
  getAppUrl,
  getMicrosoftMissingSecrets,
  getMsRedirectUri,
  handleMicrosoftGraphNotifications,
  isMicrosoftConfigured,
  renderMsOAuthCallbackHtml,
  renewExpiringMicrosoftSubscriptions,
  syncChangesFromMicrosoft,
  syncSingleTaskCompletionToMicrosoft,
  syncSingleTaskToMicrosoft,
} from './server/microsoftService.ts';
import {
  DEFAULT_TELEGRAM_BOT_USERNAME,
  ensureTelegramWebhookConfigured,
  generateTelegramLinkCode,
  getTelegramMissingSecrets,
  getTelegramTransportStatus,
  isPreviewProxyEnvironment,
  isTelegramConfigured,
  notifyUserTelegram,
  processTelegramUpdate,
  refreshLatestTelegramMessagesForUser,
  saveFeedbackServer,
  undoMessageBatchServer,
  unlinkTelegramAccount,
  verifyTelegramWebhookSecret,
} from './server/telegramService.ts';
import { getBankDetailsFromSecrets } from './server/bankService.ts';
import { QUADRANT_META, QUADRANT_ORDER, TOKEN_CONFIG, type QuadrantKey } from './src/config/tokens.ts';

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '12mb' }));
app.use(cookieParser());

const MS_STATE_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/auth/ms/callback',
};

function handleRouteError(res: Response, err: unknown, fallbackMsg: string): void {
  console.error(fallbackMsg, err);
  if (isFirestorePermissionError(err)) {
    res.status(503).json({
      error:
        'El servidor aún no tiene permiso IAM (roles/datastore.user) en tu proyecto de Firebase. Otorga ese rol a la cuenta de servicio para habilitar la sincronización del servidor.',
      code: 'IAM_PERMISSION_REQUIRED',
    });
    return;
  }
  const msg = err instanceof Error ? err.message : fallbackMsg;
  res.status(500).json({ error: msg });
}

// ==========================================
// 1. STATUS & USER SESSION BOOTSTRAP
// ==========================================
app.get('/api/health', (_req, res) => {
  const bank = getBankDetailsFromSecrets();
  res.json({
    ok: true,
    telegram: getTelegramTransportStatus(),
    microsoftConfigured: isMicrosoftConfigured(),
    adminConfigured: Boolean(getConfiguredAdminEmail()),
    bankConfigured: bank.configured,
    bankMissingFields: bank.missingFields,
  });
});

app.get('/api/me', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const profile = await ensureUserProfile(req.user!);
    const tokens = buildTokenSnapshot(profile);
    const bank = getBankDetailsFromSecrets();
    res.json({
      user: {
        uid: req.user!.uid,
        email: req.user!.email,
        emailVerified: req.user!.emailVerified,
        displayName: String(profile['displayName'] || req.user!.displayName),
        isAdmin: req.user!.isAdmin,
        telegramLinked: Boolean(profile['telegramLinked']),
        telegramUsername: profile['telegramUsername'] || null,
        msConnected: Boolean(profile['msConnected']),
        msSyncWarning: typeof profile['msSyncWarning'] === 'string' && profile['msSyncWarning'] ? profile['msSyncWarning'] : null,
      },
      tokens,
      integrations: {
        geminiConfigured: isGeminiConfigured(),
        telegramConfigured: isTelegramConfigured(),
        telegramMissingSecrets: getTelegramMissingSecrets(),
        microsoftConfigured: isMicrosoftConfigured(),
        microsoftMissingSecrets: getMicrosoftMissingSecrets(),
        adminConfigured: Boolean(getConfiguredAdminEmail()),
        msRedirectUri: getMsRedirectUri(),
        telegramWebhookUrl: `${getAppUrl()}/api/telegram/webhook`,
        telegramBotUsername: DEFAULT_TELEGRAM_BOT_USERNAME,
        isPreviewEnvironment: isPreviewProxyEnvironment(),
        bankConfigured: bank.configured,
        bankMissingFields: bank.missingFields,
      },
    });
  } catch (err) {
    handleRouteError(res, err, 'Error al cargar tu perfil.');
  }
});

app.get('/api/payments/bank-details', requireFirebaseAuth, (_req: AuthenticatedRequest, res) => {
  const bank = getBankDetailsFromSecrets();
  res.json(bank);
});

// ==========================================
// 2. CHAT, TRANSCRIPTION, TTS, UNDO, FEEDBACK
// ==========================================
app.post('/api/chat/transcribe', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    if (!isGeminiConfigured()) {
      res.status(503).json({ error: 'Falta configurar GEMINI_API_KEY en el servidor.' });
      return;
    }
    const { audioBase64, mimeType } = req.body as { audioBase64?: string; mimeType?: string };
    if (!audioBase64 || typeof audioBase64 !== 'string') {
      res.status(400).json({ error: 'No se recibió audio para transcribir.' });
      return;
    }
    // Check balance before calling Gemini (user will be charged on final send so they can review/cancel dictation!)
    const check = await checkTokensBeforeAction(req.user!.uid, 'audio');
    if (!check.allowed) {
      res.status(402).json({
        error: check.reason || 'Sin tokens suficientes.',
        code: 'OUT_OF_TOKENS',
        tokens: check.snapshot,
      });
      return;
    }
    // Pass the user's own recent/today activity names so Gemini spells them accurately
    const knownTerms: string[] = [];
    try {
      const recentSnap = await adminDb
        .collection('tasks')
        .where('userId', '==', req.user!.uid)
        .limit(80)
        .get();
      for (const d of recentSnap.docs) {
        const title = String(d.data()['title'] || '').trim();
        if (title) knownTerms.push(title);
      }
    } catch {
      // Optional context; never block transcription
    }
    const transcript = await transcribeAudioWithGemini(
      audioBase64,
      mimeType || 'audio/webm',
      knownTerms,
    );
    res.json({ transcript });
  } catch (err) {
    handleRouteError(res, err, 'No se pudo transcribir el dictado.');
  }
});

app.post('/api/chat/classify', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    if (!isGeminiConfigured()) {
      res.status(503).json({ error: 'Falta configurar GEMINI_API_KEY en el servidor.' });
      return;
    }

    const { text, inputType, imageBase64, imageMimeType, date } = req.body as {
      text?: string;
      inputType?: 'text' | 'audio' | 'image';
      imageBase64?: string;
      imageMimeType?: string;
      date?: string;
    };

    const mode: 'text' | 'audio' | 'image' =
      inputType === 'image' ? 'image' : inputType === 'audio' ? 'audio' : 'text';

    if (mode !== 'image' && (!text || !text.trim())) {
      res.status(400).json({ error: 'Escribe o dicta al menos una actividad.' });
      return;
    }
    if (mode === 'image' && (!imageBase64 || !imageMimeType)) {
      res.status(400).json({ error: 'Selecciona una imagen con tus actividades.' });
      return;
    }

    const targetDate =
      typeof date === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)
        ? date
        : new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Mexico_City',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(new Date());

    const uid = req.user!.uid;
    await ensureUserProfile(req.user!);

    // 1. Check balance BEFORE calling Gemini
    const check = await checkTokensBeforeAction(uid, mode);
    if (!check.allowed) {
      res.status(402).json({
        error: check.reason || 'No tienes tokens suficientes.',
        code: 'OUT_OF_TOKENS',
        tokens: check.snapshot,
        nextResetAt: check.nextResetAt,
      });
      return;
    }

    // 2. Gather current day's tasks for context
    const existingSnap = await adminDb
      .collection('tasks')
      .where('userId', '==', uid)
      .where('date', '==', targetDate)
      .get();

    const existingTaskById = new Map<
      string,
      { ref: FirebaseFirestore.DocumentReference; title: string; completed: boolean; msTaskId: string }
    >();
    const byQ: Record<QuadrantKey, string[]> = { q1: [], q2: [], q3: [], q4: [] };
    existingSnap.docs.forEach((d) => {
      const data = d.data();
      const q = (data['quadrant'] as QuadrantKey) || 'q4';
      const title = String(data['title'] || '');
      const completed = Boolean(data['completed']);
      existingTaskById.set(d.id, {
        ref: d.ref,
        title,
        completed,
        msTaskId: String(data['msTaskId'] || ''),
      });
      byQ[q].push(`[id:${d.id}] ${completed ? '(completada)' : '(pendiente)'} ${title}`);
    });
    const existingSummary = QUADRANT_ORDER.filter((q) => byQ[q].length > 0)
      .map((q) => `${QUADRANT_META[q].title}: ${byQ[q].join('; ')}`)
      .join('\n');

    const knownTerms = Array.from(existingTaskById.values()).map((t) => t.title).filter(Boolean);

    // 3. Call Gemini (image is processed in memory and NEVER stored)
    const result = await classifyActivities({
      text: text?.trim(),
      imageBase64: mode === 'image' ? imageBase64 : undefined,
      imageMimeType: mode === 'image' ? imageMimeType : undefined,
      existingTasksSummary: existingSummary,
      knownTerms,
    });

    // 4. Save new tasks and mark any mentioned completed tasks (strictly verified owner)
    const batchId = result.activities.length > 0 ? crypto.randomBytes(10).toString('hex') : '';
    const completedTitles: string[] = [];
    const appliedCompletedIds: string[] = [];
    const msIdsToSync: string[] = [];

    if (result.activities.length > 0 || result.completedTaskIds.length > 0) {
      const writeBatch = adminDb.batch();
      for (const act of result.activities) {
        const taskRef = adminDb.collection('tasks').doc();
        writeBatch.set(taskRef, {
          userId: uid,
          title: act.title,
          quadrant: act.quadrant,
          date: targetDate,
          completed: false,
          source: 'app',
          batchId,
          msTaskId: '',
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      for (const taskId of result.completedTaskIds) {
        const match = existingTaskById.get(taskId);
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
          syncSingleTaskCompletionToMicrosoft(uid, taskId, true).catch(() => {}),
        ),
      );
    }

    // Silently refresh Telegram's latest /tareas & /hoy messages if tasks changed
    if (result.activities.length > 0 || appliedCompletedIds.length > 0) {
      void refreshLatestTelegramMessagesForUser(uid, targetDate).catch(() => {});
    }

    // 5. Deduct tokens AFTER Gemini succeeds
    const { snapshot, usageLine } = await deductTokensAfterSuccess(uid, mode);

    // 6. Save chat history to Firestore
    const cleanInput = (
      result.extractedText ||
      text?.trim() ||
      (mode === 'image' ? 'Imagen con actividades' : '')
    ).slice(0, 4000);

    await adminDb.collection('messages').add({
      userId: uid,
      role: 'user',
      content: cleanInput,
      inputType: mode,
      source: 'app',
      tokenFooter: '',
      date: targetDate,
      batchId: '',
      undone: false,
      originalUserInput: '',
      feedbackVote: 'none',
      feedbackReason: '',
      createdAt: FieldValue.serverTimestamp(),
    });

    const summaryText = formatClassifiedSummaryText(result.activities);
    const completedSummaryText =
      completedTitles.length > 0
        ? `Completadas:\n${completedTitles.map((t) => `- ${t}`).join('\n')}`
        : '';
    const extraParts = [completedSummaryText, summaryText].filter(Boolean).join('\n\n');
    const fullBody = extraParts ? `${result.reply}\n\n${extraParts}` : result.reply;

    const assistantMsgRef = await adminDb.collection('messages').add({
      userId: uid,
      role: 'assistant',
      content: fullBody.slice(0, 4000),
      inputType: mode,
      source: 'app',
      tokenFooter: usageLine,
      date: targetDate,
      batchId,
      completedTaskIds: appliedCompletedIds,
      undone: false,
      originalUserInput: cleanInput.slice(0, 2000),
      feedbackVote: 'none',
      feedbackReason: '',
      createdAt: FieldValue.serverTimestamp(),
    });

    res.json({
      messageId: assistantMsgRef.id,
      reply: fullBody,
      tokenFooter: usageLine,
      activities: result.activities,
      batchId,
      tokens: snapshot,
    });
  } catch (err) {
    handleRouteError(res, err, 'No se pudieron clasificar tus actividades.');
  }
});

app.post('/api/chat/rewrite', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    if (!isGeminiConfigured()) {
      res.status(503).json({ error: 'Falta configurar GEMINI_API_KEY en el servidor.' });
      return;
    }

    const { messageId } = req.body as { messageId?: string };
    if (!messageId) {
      res.status(400).json({ error: 'Falta el identificador del mensaje.' });
      return;
    }

    const uid = req.user!.uid;
    const check = await checkTokensBeforeAction(uid, 'rewrite');
    if (!check.allowed) {
      res.status(402).json({
        error: check.reason || 'Sin tokens suficientes.',
        code: 'OUT_OF_TOKENS',
        tokens: check.snapshot,
        nextResetAt: check.nextResetAt,
      });
      return;
    }

    const msgSnap = await adminDb.collection('messages').doc(messageId).get();
    if (!msgSnap.exists || msgSnap.data()?.['userId'] !== uid) {
      res.status(404).json({ error: 'Mensaje no encontrado.' });
      return;
    }

    const originalInput = String(msgSnap.data()?.['originalUserInput'] || '');
    const targetDate = String(msgSnap.data()?.['date'] || '');
    if (!originalInput) {
      res.status(400).json({ error: 'Este mensaje no tiene texto original para volver a escribir.' });
      return;
    }

    const result = await classifyActivities({
      text: originalInput,
      isRewrite: true,
    });

    // Undo previous batch created by that message
    await undoMessageBatchServer(uid, messageId);

    const batchId = result.activities.length > 0 ? crypto.randomBytes(10).toString('hex') : '';
    if (result.activities.length > 0) {
      const writeBatch = adminDb.batch();
      for (const act of result.activities) {
        const taskRef = adminDb.collection('tasks').doc();
        writeBatch.set(taskRef, {
          userId: uid,
          title: act.title,
          quadrant: act.quadrant,
          date: targetDate,
          completed: false,
          source: 'app',
          batchId,
          msTaskId: '',
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      await writeBatch.commit();
    }

    if (targetDate) {
      void refreshLatestTelegramMessagesForUser(uid, targetDate).catch(() => {});
    }

    const { snapshot, usageLine } = await deductTokensAfterSuccess(uid, 'rewrite');
    const summaryText = formatClassifiedSummaryText(result.activities);
    const fullBody = summaryText ? `${result.reply}\n\n${summaryText}` : result.reply;

    const newMsgRef = await adminDb.collection('messages').add({
      userId: uid,
      role: 'assistant',
      content: fullBody.slice(0, 4000),
      inputType: 'rewrite',
      source: 'app',
      tokenFooter: usageLine,
      date: targetDate,
      batchId,
      undone: false,
      originalUserInput: originalInput.slice(0, 2000),
      feedbackVote: 'none',
      feedbackReason: '',
      createdAt: FieldValue.serverTimestamp(),
    });

    res.json({
      messageId: newMsgRef.id,
      reply: fullBody,
      tokenFooter: usageLine,
      activities: result.activities,
      batchId,
      tokens: snapshot,
    });
  } catch (err) {
    handleRouteError(res, err, 'No se pudo volver a escribir la respuesta.');
  }
});

app.post('/api/chat/undo', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { messageId } = req.body as { messageId?: string };
    if (!messageId) {
      res.status(400).json({ error: 'Falta el mensaje a deshacer.' });
      return;
    }
    const undoneCount = await undoMessageBatchServer(req.user!.uid, messageId);
    const msgSnap = await adminDb.collection('messages').doc(messageId).get();
    const targetDate = String(msgSnap.data()?.['date'] || '');
    if (targetDate) {
      void refreshLatestTelegramMessagesForUser(req.user!.uid, targetDate).catch(() => {});
    }
    res.json({ ok: true, undoneCount });
  } catch (err) {
    handleRouteError(res, err, 'No se pudo deshacer el cambio.');
  }
});

app.post('/api/chat/feedback', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { messageId, vote, reason } = req.body as {
      messageId?: string;
      vote?: 'like' | 'dislike';
      reason?: string;
    };
    if (!messageId || (vote !== 'like' && vote !== 'dislike')) {
      res.status(400).json({ error: 'Datos de opinión incompletos.' });
      return;
    }
    await saveFeedbackServer({
      userId: req.user!.uid,
      messageId,
      vote,
      reason: typeof reason === 'string' ? reason.trim() : '',
      source: 'app',
    });
    res.json({ ok: true });
  } catch (err) {
    handleRouteError(res, err, 'No se pudo guardar tu opinión.');
  }
});

// Listen in web app is FREE (0 tokens) and does NOT read tokenFooter aloud
app.post('/api/chat/tts', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    if (!isGeminiConfigured()) {
      res.status(503).json({ error: 'Falta configurar GEMINI_API_KEY en el servidor.' });
      return;
    }
    const { text } = req.body as { text?: string };
    if (!text || !text.trim()) {
      res.status(400).json({ error: 'No hay texto para escuchar.' });
      return;
    }
    const wavBuffer = await generateSpeechWav(text.trim());
    res.json({
      audioBase64: wavBuffer.toString('base64'),
      mimeType: 'audio/wav',
    });
  } catch (err) {
    handleRouteError(res, err, 'No se pudo reproducir el audio.');
  }
});

// ==========================================
// 3. TELEGRAM INTEGRATION & WEBHOOK
// ==========================================
app.post('/api/telegram/link', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    if (!isTelegramConfigured()) {
      res.status(503).json({
        error: 'Falta configurar Telegram.',
        missingSecrets: getTelegramMissingSecrets(),
      });
      return;
    }
    const result = await generateTelegramLinkCode(req.user!.uid);
    res.json(result);
  } catch (err) {
    handleRouteError(res, err, 'No se pudo generar el enlace de Telegram.');
  }
});

app.post('/api/telegram/unlink', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    await unlinkTelegramAccount(req.user!.uid);
    res.json({ ok: true });
  } catch (err) {
    handleRouteError(res, err, 'No se pudo desconectar Telegram.');
  }
});

app.post('/api/telegram/sync-webhook', requireFirebaseAuth, async (_req: AuthenticatedRequest, res) => {
  try {
    const result = await ensureTelegramWebhookConfigured();
    if (!result.ok) {
      res.status(503).json({ error: result.error || 'No se pudo activar el webhook de Telegram.' });
      return;
    }
    res.json(result);
  } catch (err) {
    handleRouteError(res, err, 'No se pudo activar el webhook de Telegram.');
  }
});

app.post('/api/telegram/webhook', async (req: Request, res: Response) => {
  try {
    const secretHeader = req.headers['x-telegram-bot-api-secret-token'];
    const token = typeof secretHeader === 'string' ? secretHeader : undefined;
    if (!verifyTelegramWebhookSecret(token)) {
      res.status(401).json({ error: 'Unauthorized webhook secret' });
      return;
    }
    // Finish ALL processing before responding to Telegram webhook
    await processTelegramUpdate(req.body);
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Telegram webhook processing error:', err);
    res.status(200).json({ ok: true });
  }
});

// ==========================================
// 4. MICROSOFT TO DO OAUTH & EXPORT
// ==========================================
app.get('/api/ms/auth-url', requireFirebaseAuth, (req: AuthenticatedRequest, res) => {
  if (!isMicrosoftConfigured()) {
    res.status(503).json({
      error: 'Falta configurar Microsoft To Do.',
      missingSecrets: getMicrosoftMissingSecrets(),
    });
    return;
  }
  try {
    const { url, nonce } = createMicrosoftAuthUrl(req.user!.uid);
    res.cookie(MS_STATE_COOKIE_NAME, nonce, {
      ...MS_STATE_COOKIE_OPTIONS,
      maxAge: 10 * 60 * 1000,
    });
    res.json({ url });
  } catch (err) {
    handleRouteError(res, err, 'No se pudo iniciar la conexión con Microsoft.');
  }
});

app.get(['/auth/ms/callback', '/auth/ms/callback/'], async (req: Request, res: Response) => {
  const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
  const errorDesc =
    typeof req.query['error_description'] === 'string' ? req.query['error_description'] : undefined;
  const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
  const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
  const stateNonce = req.cookies?.[MS_STATE_COOKIE_NAME] as string | undefined;

  res.clearCookie(MS_STATE_COOKIE_NAME, MS_STATE_COOKIE_OPTIONS);

  const stateCheck = consumeMicrosoftState(state, stateNonce);
  if (error || !code || !stateCheck.valid || !stateCheck.userId) {
    res
      .status(400)
      .type('html')
      .send(renderMsOAuthCallbackHtml(false, errorDesc || error || 'Estado OAuth inválido o vencido.'));
    return;
  }

  try {
    await exchangeMicrosoftCodeAndSave(stateCheck.userId, code);
    res.type('html').send(renderMsOAuthCallbackHtml(true));
  } catch (err) {
    console.error('Microsoft OAuth callback error:', err);
    const msg = err instanceof Error ? err.message : 'No se pudo intercambiar el código de Microsoft.';
    res.status(500).type('html').send(renderMsOAuthCallbackHtml(false, msg));
  }
});

app.post('/api/ms/disconnect', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    await disconnectMicrosoftAccount(req.user!.uid);
    res.json({ ok: true });
  } catch (err) {
    handleRouteError(res, err, 'No se pudo desconectar Microsoft To Do.');
  }
});

app.post('/api/ms/export', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { date } = req.body as { date?: string };
    const targetDate =
      typeof date === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)
        ? date
        : new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Mexico_City',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(new Date());

    const result = await exportTasksToMicrosoftToDo(req.user!.uid, targetDate);
    res.json(result);
  } catch (err) {
    handleRouteError(res, err, 'No se pudo exportar a Microsoft To Do.');
  }
});

// Sync single task title / quadrant / completion status to Microsoft To Do + silent Telegram refresh (0 tokens)
app.post('/api/ms/tasks/:taskId/sync', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const taskId = req.params['taskId'];
    const { title, quadrant, completed, refreshOnly } = req.body as {
      title?: string;
      quadrant?: string;
      completed?: boolean;
      refreshOnly?: boolean;
    };
    if (!taskId) {
      res.status(400).json({ error: 'Falta el identificador de la actividad.' });
      return;
    }
    const overrides: {
      title?: string;
      quadrant?: QuadrantKey;
      completed?: boolean;
      refreshOnly?: boolean;
    } = {};
    if (typeof title === 'string') {
      overrides.title = title.trim().slice(0, 300);
    }
    if (typeof quadrant === 'string' && QUADRANT_ORDER.includes(quadrant as QuadrantKey)) {
      overrides.quadrant = quadrant as QuadrantKey;
    }
    if (typeof completed === 'boolean') {
      overrides.completed = completed;
    }
    if (refreshOnly === true) {
      overrides.refreshOnly = true;
    }
    const result = await syncSingleTaskToMicrosoft(req.user!.uid, taskId, overrides);
    res.json(result);
  } catch (err) {
    handleRouteError(res, err, 'No se pudo sincronizar la actividad en Microsoft To Do.');
  }
});

// Delete task from Microsoft To Do + Firestore + silent Telegram refresh (0 tokens)
app.delete('/api/ms/tasks/:taskId', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const taskId = req.params['taskId'];
    if (!taskId) {
      res.status(400).json({ error: 'Falta el identificador de la actividad.' });
      return;
    }
    const result = await deleteTaskEverywhere(req.user!.uid, taskId);
    res.json(result);
  } catch (err) {
    handleRouteError(res, err, 'No se pudo eliminar la actividad.');
  }
});

// Sync single task completion status to Microsoft To Do (0 tokens)
app.post('/api/ms/tasks/:taskId/status', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const taskId = req.params['taskId'];
    const { completed } = req.body as { completed?: boolean };
    if (!taskId || typeof completed !== 'boolean') {
      res.status(400).json({ error: 'Datos de estado inválidos.' });
      return;
    }
    const result = await syncSingleTaskCompletionToMicrosoft(req.user!.uid, taskId, completed);
    res.json(result);
  } catch (err) {
    handleRouteError(res, err, 'No se pudo sincronizar el estado en Microsoft To Do.');
  }
});

// Full 3-way pull sync (title edits, completions, verified deletes) from Microsoft To Do (0 tokens)
const handleMsPullSync = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { date } = (req.body || {}) as { date?: string };
    const targetDate =
      typeof date === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)
        ? date
        : new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Mexico_City',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(new Date());

    const result = await syncChangesFromMicrosoft(req.user!.uid, targetDate);
    res.json(result);
  } catch (err) {
    handleRouteError(res, err, 'No se pudo revisar los cambios en Microsoft To Do.');
  }
};

app.post('/api/ms/sync', requireFirebaseAuth, handleMsPullSync);
app.post('/api/ms/sync-completed', requireFirebaseAuth, handleMsPullSync);

// Microsoft Graph change notifications webhook (validation handshake + clientState verification)
app.post('/api/ms/webhook', async (req: Request, res: Response) => {
  const validationToken = req.query['validationToken'];
  if (typeof validationToken === 'string' && validationToken.length > 0) {
    res.status(200).type('text/plain').send(validationToken);
    return;
  }

  try {
    await handleMicrosoftGraphNotifications(req.body);
  } catch (err) {
    console.error('Microsoft Graph webhook processing error:', err);
  }
  res.status(202).json({ ok: true });
});

// Renew expiring Microsoft Graph subscriptions (Cloud Scheduler via CRON_SECRET or verified admin)
app.post('/api/ms/subscriptions/renew', async (req: Request, res: Response) => {
  const configuredSecret = process.env['CRON_SECRET']?.trim();
  const headerSecret = typeof req.headers['x-cron-secret'] === 'string' ? req.headers['x-cron-secret'].trim() : '';

  if (configuredSecret && headerSecret) {
    const a = Buffer.from(configuredSecret, 'utf8');
    const b = Buffer.from(headerSecret, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      try {
        const result = await renewExpiringMicrosoftSubscriptions();
        res.json(result);
      } catch (err) {
        handleRouteError(res, err, 'No se pudieron renovar las suscripciones de Microsoft.');
      }
      return;
    }
    res.status(401).json({ error: 'CRON_SECRET inválido.' });
    return;
  }

  await requireFirebaseAuth(req as AuthenticatedRequest, res, async () => {
    await requireAdmin(req as AuthenticatedRequest, res, async () => {
      try {
        const result = await renewExpiringMicrosoftSubscriptions();
        res.json(result);
      } catch (err) {
        handleRouteError(res, err, 'No se pudieron renovar las suscripciones de Microsoft.');
      }
    });
  });
});

// ==========================================
// 5. PAYMENTS & ADMIN PANEL
// ==========================================
app.post('/api/payments/submit', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { proofDataUrl } = req.body as { proofDataUrl?: string };
    if (!proofDataUrl || typeof proofDataUrl !== 'string' || !proofDataUrl.startsWith('data:image/')) {
      res.status(400).json({ error: 'Sube una captura válida en formato de imagen.' });
      return;
    }

    // Validate compressed image size (< 700 KB binary)
    const commaIdx = proofDataUrl.indexOf(',');
    const b64 = commaIdx >= 0 ? proofDataUrl.slice(commaIdx + 1) : '';
    const estimatedBytes = Math.floor((b64.length * 3) / 4);
    if (estimatedBytes > TOKEN_CONFIG.payment.maxProofBytes) {
      res.status(400).json({ error: 'La imagen debe pesar menos de 700 KB.' });
      return;
    }

    const uid = req.user!.uid;
    const profile = await ensureUserProfile(req.user!);

    const paymentRef = await adminDb.collection('payments').add({
      userId: uid,
      userEmail: req.user!.email,
      userName: String(profile['displayName'] || req.user!.displayName),
      amountMxn: TOKEN_CONFIG.payment.priceMxn,
      status: 'pending',
      proofDataUrl,
      rejectionReason: '',
      source: 'app',
      createdAt: FieldValue.serverTimestamp(),
      reviewedAt: null,
      reviewedBy: null,
    });

    res.json({ ok: true, paymentId: paymentRef.id, status: 'pending' });
  } catch (err) {
    handleRouteError(res, err, 'No se pudo enviar tu comprobante.');
  }
});

app.post(
  '/api/admin/bank-details',
  requireFirebaseAuth,
  requireAdmin,
  async (req: AuthenticatedRequest, res) => {
    try {
      const { bankName, clabe, accountHolder, concept } = req.body as {
        bankName?: string;
        clabe?: string;
        accountHolder?: string;
        concept?: string;
      };

      const cleanBank = (bankName || '').trim().slice(0, 120);
      const cleanClabe = (clabe || '').trim().slice(0, 40);
      const cleanHolder = (accountHolder || '').trim().slice(0, 150);
      const cleanConcept = (concept || TOKEN_CONFIG.payment.defaultConcept).trim().slice(0, 120);

      if (!cleanBank || !cleanClabe || !cleanHolder) {
        res.status(400).json({ error: 'Completa banco, CLABE y nombre del titular.' });
        return;
      }

      await adminDb.collection('appConfig').doc('bankDetails').set({
        bankName: cleanBank,
        clabe: cleanClabe,
        accountHolder: cleanHolder,
        concept: cleanConcept || TOKEN_CONFIG.payment.defaultConcept,
        amountMxn: TOKEN_CONFIG.payment.priceMxn,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: req.user!.email,
      });

      res.json({ ok: true });
    } catch (err) {
      handleRouteError(res, err, 'No se pudieron guardar los datos bancarios.');
    }
  },
);

app.post(
  '/api/admin/payments/:paymentId/decision',
  requireFirebaseAuth,
  requireAdmin,
  async (req: AuthenticatedRequest, res) => {
    try {
      const paymentId = req.params['paymentId'];
      const { decision, rejectionReason } = req.body as {
        decision?: 'approved' | 'rejected';
        rejectionReason?: string;
      };

      if (!paymentId || (decision !== 'approved' && decision !== 'rejected')) {
        res.status(400).json({ error: 'Decisión inválida.' });
        return;
      }

      const cleanReason = (rejectionReason || '').trim().slice(0, 500);
      if (decision === 'rejected' && !cleanReason) {
        res.status(400).json({ error: 'Escribe el motivo del rechazo.' });
        return;
      }

      const paymentRef = adminDb.collection('payments').doc(paymentId);
      const paymentSnap = await paymentRef.get();
      if (!paymentSnap.exists) {
        res.status(404).json({ error: 'Registro de pago no encontrado.' });
        return;
      }

      const paymentData = paymentSnap.data()!;
      if (paymentData['status'] !== 'pending') {
        res.status(400).json({ error: 'Este pago ya fue revisado.' });
        return;
      }

      const targetUserId = String(paymentData['userId']);
      let premiumUntilIso: string | null = null;

      if (decision === 'approved') {
        const userRef = adminDb.collection('users').doc(targetUserId);
        const userSnap = await userRef.get();
        const currentUntil = userSnap.data()?.['premiumUntil'] as string | null | undefined;
        const baseTime =
          currentUntil && Date.parse(currentUntil) > Date.now()
            ? Date.parse(currentUntil)
            : Date.now();
        premiumUntilIso = new Date(
          baseTime + TOKEN_CONFIG.payment.durationDays * 24 * 60 * 60 * 1000,
        ).toISOString();

        await userRef.update({
          plan: 'premium',
          premiumUntil: premiumUntilIso,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      // Delete proof image after decision, preserve payment record!
      await paymentRef.update({
        status: decision,
        proofDataUrl: null,
        rejectionReason: decision === 'rejected' ? cleanReason : '',
        reviewedAt: FieldValue.serverTimestamp(),
        reviewedBy: req.user!.email,
      });

      const notifTitle =
        decision === 'approved' ? 'Pago aprobado: Plan Premium activo' : 'Comprobante rechazado';
      const notifBody =
        decision === 'approved'
          ? `Tu Plan Premium está activo por ${TOKEN_CONFIG.payment.durationDays} días (hasta el ${new Date(premiumUntilIso!).toLocaleDateString('es-MX')}).`
          : `Tu comprobante fue rechazado. Motivo: ${cleanReason}`;

      // Notify in-app
      await adminDb.collection('notifications').add({
        userId: targetUserId,
        title: notifTitle,
        body: notifBody,
        read: false,
        createdAt: FieldValue.serverTimestamp(),
      });

      // Notify in Telegram if linked
      const tgPrefix = decision === 'approved' ? '✅' : '❌';
      await notifyUserTelegram(targetUserId, `${tgPrefix} ${notifTitle}\n${notifBody}`);

      res.json({ ok: true, status: decision, premiumUntil: premiumUntilIso });
    } catch (err) {
      handleRouteError(res, err, 'No se pudo procesar la decisión del pago.');
    }
  },
);

// ==========================================
// 6. VITE MIDDLEWARE / PRODUCTION STATIC
// ==========================================
async function startServer() {
  const port = Number(process.env['PORT'] || 3000);

  if (process.env['NODE_ENV'] !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve('dist');
    app.use(express.static(distPath));
    app.get(/.*/, (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Matriz Eisenhower server listening on http://0.0.0.0:${port}`);
    if (isTelegramConfigured()) {
      void ensureTelegramWebhookConfigured().then((r) => {
        if (r.ok) {
          console.log(
            r.mode === 'preview_readonly'
              ? 'Telegram en vista previa (webhook intacto).'
              : `Telegram webhook verificado: ${r.webhookUrl}`,
          );
        } else {
          console.warn(`Telegram webhook pendiente: ${r.error}`);
        }
      });
    }
  });
}

startServer();
