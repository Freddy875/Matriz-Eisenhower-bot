import type { QuadrantKey } from '../src/config/tokens.ts';

export const TODO_QUADRANT_CIRCLE: Record<QuadrantKey, string> = {
  q1: '🔴',
  q2: '🟡',
  q3: '🟠',
  q4: '⚪',
};

const LEADING_TODO_PREFIX_RE = /^(?:(?:🔴|🟡|🟠|⚪\uFE0F?|❗\uFE0F?)\s*)+/u;

export function stripTodoTitlePrefixes(rawTitle: string): string {
  return (rawTitle || '').trimStart().replace(LEADING_TODO_PREFIX_RE, '').trim();
}

export function buildMsTodoTaskTitle(rawTitle: string, quadrant: QuadrantKey): string {
  const cleanTitle = stripTodoTitlePrefixes(rawTitle);
  const circle = TODO_QUADRANT_CIRCLE[quadrant];
  const isUrgent = quadrant === 'q1' || quadrant === 'q3';
  if (!cleanTitle) {
    return isUrgent ? `${circle} ❗` : circle;
  }
  return isUrgent ? `${circle} ❗ ${cleanTitle}` : `${circle} ${cleanTitle}`;
}

export interface MsTodoTaskPayload {
  title: string;
  importance: 'high' | 'normal';
  status?: 'completed' | 'notStarted';
}

export function buildMsTodoTaskPayload(
  rawTitle: string,
  quadrant: QuadrantKey,
  completed?: boolean,
): MsTodoTaskPayload {
  const title = buildMsTodoTaskTitle(rawTitle, quadrant);
  const isImportant = quadrant === 'q1' || quadrant === 'q2';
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

/**
 * Classifies a Microsoft To Do task strictly from its marks (❗ and importance/star),
 * never from the quadrant circle, and strips both circles and ❗ from the saved app title:
 * - "❗" + importance "high" (star) => q1 (Urgente e importante -> 🔴)
 * - No "❗" + importance "high" (star) => q2 (No urgente pero importante -> 🟡)
 * - "❗" + importance normal => q3 (Urgente, no importante -> 🟠)
 * - No "❗" + importance normal => q4 (No urgente y no importante -> ⚪)
 */
export function classifyFromTodoMarks(
  rawTitle: string,
  importance?: string,
): { title: string; quadrant: QuadrantKey } {
  const trimmedStart = (rawTitle || '').trimStart();
  const prefixMatch = trimmedStart.match(LEADING_TODO_PREFIX_RE);
  const leadingPrefix = prefixMatch ? prefixMatch[0] : '';
  const hasUrgentMark = leadingPrefix.includes('❗');
  const isImportant = (importance || '').toLowerCase() === 'high';
  const title = stripTodoTitlePrefixes(rawTitle).slice(0, 300);

  let quadrant: QuadrantKey = 'q4';
  if (hasUrgentMark && isImportant) quadrant = 'q1';
  else if (!hasUrgentMark && isImportant) quadrant = 'q2';
  else if (hasUrgentMark && !isImportant) quadrant = 'q3';

  return { title, quadrant };
}

export interface LocalSyncTaskState {
  title: string;
  quadrant: QuadrantKey;
  completed: boolean;
  updatedAtMs: number;
}

export interface RemoteSyncTaskState {
  rawTitle: string;
  importance?: string;
  completed: boolean;
  modifiedMs: number;
}

export interface StoredMsTaskSyncState {
  lastPushedAtMs?: number;
  lastPushedMsModifiedMs?: number;
  lastPushedTitle?: string;
  lastPushedQuadrant?: QuadrantKey;
  lastPushedCompleted?: boolean;
  lastPushedRemoteTitle?: string;
}

export type ReconcileAction =
  | { kind: 'noop' }
  | {
      kind: 'pull_from_remote';
      nextTitle: string;
      nextQuadrant: QuadrantKey;
      nextCompleted: boolean;
      titleChanged: boolean;
      quadrantChanged: boolean;
      completedChanged: boolean;
      normalizeRemotePayload: MsTodoTaskPayload | null;
    }
  | {
      kind: 'push_local_to_remote';
      payload: MsTodoTaskPayload;
    }
  | {
      kind: 'normalize_remote_title_only';
      payload: MsTodoTaskPayload;
    };

export function isRemoteEchoOfOwnPush(
  remoteRawTrimmed: string,
  remoteQuadrant: QuadrantKey,
  remoteCompleted: boolean,
  remoteModifiedMs: number,
  syncState: StoredMsTaskSyncState,
  nowMs: number,
): boolean {
  if (
    remoteModifiedMs > 0 &&
    typeof syncState.lastPushedMsModifiedMs === 'number' &&
    syncState.lastPushedMsModifiedMs > 0 &&
    remoteModifiedMs === syncState.lastPushedMsModifiedMs
  ) {
    return true;
  }

  if (
    typeof syncState.lastPushedAtMs === 'number' &&
    syncState.lastPushedAtMs > 0 &&
    Math.abs(nowMs - syncState.lastPushedAtMs) < 15_000 &&
    remoteRawTrimmed === (syncState.lastPushedRemoteTitle || '') &&
    remoteQuadrant === syncState.lastPushedQuadrant &&
    remoteCompleted === Boolean(syncState.lastPushedCompleted)
  ) {
    return true;
  }

  return false;
}

export function reconcileLinkedTodoTask(
  local: LocalSyncTaskState,
  remote: RemoteSyncTaskState,
  syncState: StoredMsTaskSyncState,
  nowMs = Date.now(),
): ReconcileAction {
  const localCleanTitle = stripTodoTitlePrefixes(local.title);
  const remoteRawTrimmed = (remote.rawTitle || '').trim();
  const { title: remoteCleanTitle, quadrant: remoteQuadrant } = classifyFromTodoMarks(
    remoteRawTrimmed,
    remote.importance,
  );
  const remoteCompleted = remote.completed;

  const titleDiffers = Boolean(remoteCleanTitle) && remoteCleanTitle !== localCleanTitle;
  const quadrantDiffers = remoteQuadrant !== local.quadrant;
  const completedDiffers = remoteCompleted !== local.completed;
  const anySemanticDiff = titleDiffers || quadrantDiffers || completedDiffers;

  const expectedRemoteForLocal = buildMsTodoTaskTitle(localCleanTitle, local.quadrant);
  const remoteWasOurOwnPush = isRemoteEchoOfOwnPush(
    remoteRawTrimmed,
    remoteQuadrant,
    remoteCompleted,
    remote.modifiedMs,
    syncState,
    nowMs,
  );

  if (!anySemanticDiff) {
    // Only add/restore/fix the quadrant circle on pending tasks without touching Firestore
    if (!remoteCompleted && remoteRawTrimmed !== expectedRemoteForLocal && !remoteWasOurOwnPush) {
      return {
        kind: 'normalize_remote_title_only',
        payload: buildMsTodoTaskPayload(localCleanTitle, local.quadrant, local.completed),
      };
    }
    return { kind: 'noop' };
  }

  if (remoteWasOurOwnPush) {
    // Remote has not changed since our own push; never let our own push overwrite a local edit
    if (
      typeof syncState.lastPushedAtMs === 'number' &&
      local.updatedAtMs > syncState.lastPushedAtMs + 500
    ) {
      return {
        kind: 'push_local_to_remote',
        payload: buildMsTodoTaskPayload(localCleanTitle, local.quadrant, local.completed),
      };
    }
    return { kind: 'noop' };
  }

  // Last-write-wins: compare remote lastModifiedDateTime vs local updatedAt
  const remoteIsNewer = remote.modifiedMs >= local.updatedAtMs - 1000;

  if (remoteIsNewer) {
    const nextTitle = titleDiffers ? remoteCleanTitle : localCleanTitle;
    const nextQuadrant = quadrantDiffers ? remoteQuadrant : local.quadrant;
    const nextCompleted = completedDiffers ? remoteCompleted : local.completed;
    const expectedRemoteForNext = buildMsTodoTaskTitle(nextTitle, nextQuadrant);
    const needsRemoteNormalization =
      remoteRawTrimmed !== expectedRemoteForNext && (!nextCompleted || titleDiffers || quadrantDiffers);

    return {
      kind: 'pull_from_remote',
      nextTitle,
      nextQuadrant,
      nextCompleted,
      titleChanged: titleDiffers,
      quadrantChanged: quadrantDiffers,
      completedChanged: completedDiffers,
      normalizeRemotePayload: needsRemoteNormalization
        ? buildMsTodoTaskPayload(nextTitle, nextQuadrant, nextCompleted)
        : null,
    };
  }

  return {
    kind: 'push_local_to_remote',
    payload: buildMsTodoTaskPayload(localCleanTitle, local.quadrant, local.completed),
  };
}
