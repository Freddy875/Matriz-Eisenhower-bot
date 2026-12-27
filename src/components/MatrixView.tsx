import { useCallback, useEffect, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent } from 'react';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  serverTimestamp,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import {
  ArrowRightLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Pencil,
  Plus,
  Send,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { db, handleFirestoreError, OperationType } from '../firebase';
import {
  QUADRANT_META,
  QUADRANT_ORDER,
  type QuadrantKey,
  type TokenSnapshot,
} from '../config/tokens';
import { formatLongSpanishDate, formatResetTime, getTodayLocalIso, shiftIsoDate } from '../lib/dates';
import { apiFetch } from '../lib/api';
import { compareMatrixTasks, computeReorderUpdates, SORT_ORDER_STEP } from '../lib/taskOrder';

export interface MatrixTask {
  id: string;
  userId: string;
  title: string;
  quadrant: QuadrantKey;
  date: string;
  completed: boolean;
  source: 'app' | 'telegram' | 'manual';
  batchId: string;
  msTaskId: string;
  sortOrder?: number;
  createdAtMs?: number;
}

interface ActiveDragState {
  task: MatrixTask;
  pointerId: number;
  pointerType: string;
  clientX: number;
  clientY: number;
  grabOffsetX: number;
  grabOffsetY: number;
  cardWidth: number;
  hoverQuadrant: QuadrantKey | null;
  dropIndex: number | null;
}

interface PendingPressState {
  task: MatrixTask;
  pointerId: number;
  pointerType: string;
  startX: number;
  startY: number;
  grabOffsetX: number;
  grabOffsetY: number;
  cardWidth: number;
  activated: boolean;
}

const MOUSE_DRAG_THRESHOLD_PX = 6;
const TOUCH_SCROLL_CANCEL_PX = 8;
const TOUCH_LONG_PRESS_MS = 320;
const AUTO_SCROLL_EDGE_PX = 64;
const AUTO_SCROLL_SPEED_PX = 10;

function hitTestDropTarget(
  clientX: number,
  clientY: number,
): { quadrant: QuadrantKey | null; dropIndex: number | null } {
  const quadrantEls = Array.from(document.querySelectorAll<HTMLElement>('[data-quadrant-drop]'));
  for (const qEl of quadrantEls) {
    const rect = qEl.getBoundingClientRect();
    if (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      const qKey = qEl.dataset['quadrantDrop'] as QuadrantKey | undefined;
      if (!qKey || !QUADRANT_ORDER.includes(qKey)) continue;
      const itemEls = Array.from(qEl.querySelectorAll<HTMLElement>('[data-task-item]'));
      let dropIndex = itemEls.length;
      for (let i = 0; i < itemEls.length; i += 1) {
        const itemRect = itemEls[i].getBoundingClientRect();
        const midY = itemRect.top + itemRect.height / 2;
        if (clientY < midY) {
          dropIndex = i;
          break;
        }
      }
      return { quadrant: qKey, dropIndex };
    }
  }
  return { quadrant: null, dropIndex: null };
}

interface MatrixViewProps {
  userId: string;
  selectedDate: string;
  onChangeDate: (nextDate: string) => void;
  tasks: MatrixTask[];
  tokens: TokenSnapshot | null;
  msConfigured: boolean;
  msConnected: boolean;
  onExportMicrosoft: () => Promise<void>;
  msExporting: boolean;
  msStatusMessage: string | null;
  msErrorMessage: string | null;
  onGoToPlans: () => void;
  onGoToMicrosoft: () => void;
}

export function MatrixView({
  userId,
  selectedDate,
  onChangeDate,
  tasks,
  tokens,
  msConfigured,
  msConnected,
  onExportMicrosoft,
  msExporting,
  msStatusMessage,
  msErrorMessage,
  onGoToPlans,
  onGoToMicrosoft,
}: MatrixViewProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [movingId, setMovingId] = useState<string | null>(null);
  const [addingQuadrant, setAddingQuadrant] = useState<QuadrantKey | null>(null);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [dragState, setDragState] = useState<ActiveDragState | null>(null);

  const tasksRef = useRef<MatrixTask[]>(tasks);
  tasksRef.current = tasks;
  const pendingPressRef = useRef<PendingPressState | null>(null);
  const activeDragRef = useRef<ActiveDragState | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const prevUserSelectRef = useRef<string>('');
  const prevWebkitUserSelectRef = useRef<string>('');

  const todayIso = getTodayLocalIso();
  const isToday = selectedDate === todayIso;
  const outOfTokens = Boolean(tokens && (tokens.dailyRemaining <= 0 || tokens.weeklyRemaining <= 0));

  const stopAutoScroll = useCallback(() => {
    if (autoScrollRafRef.current !== null) {
      window.cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
  }, []);

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const cleanupDragSession = useCallback(() => {
    clearLongPressTimer();
    stopAutoScroll();
    const hadActive = activeDragRef.current !== null;
    pendingPressRef.current = null;
    activeDragRef.current = null;
    setDragState(null);
    if (hadActive) {
      document.body.style.userSelect = prevUserSelectRef.current;
      (document.body.style as CSSStyleDeclaration & { webkitUserSelect?: string }).webkitUserSelect =
        prevWebkitUserSelectRef.current;
    }
  }, [clearLongPressTimer, stopAutoScroll]);

  const updateActiveDragPosition = useCallback((clientX: number, clientY: number) => {
    const current = activeDragRef.current;
    if (!current) return;
    lastPointerRef.current = { x: clientX, y: clientY };
    const hit = hitTestDropTarget(clientX, clientY);
    const next: ActiveDragState = {
      ...current,
      clientX,
      clientY,
      hoverQuadrant: hit.quadrant,
      dropIndex: hit.dropIndex,
    };
    activeDragRef.current = next;
    setDragState(next);
  }, []);

  const startAutoScrollLoop = useCallback(() => {
    if (autoScrollRafRef.current !== null) return;
    const step = () => {
      if (!activeDragRef.current) {
        autoScrollRafRef.current = null;
        return;
      }
      const { y } = lastPointerRef.current;
      const vh = window.innerHeight;
      let delta = 0;
      if (y < AUTO_SCROLL_EDGE_PX) {
        const factor = Math.max(0.25, (AUTO_SCROLL_EDGE_PX - y) / AUTO_SCROLL_EDGE_PX);
        delta = -Math.round(AUTO_SCROLL_SPEED_PX * factor);
      } else if (y > vh - AUTO_SCROLL_EDGE_PX) {
        const factor = Math.max(0.25, (y - (vh - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX);
        delta = Math.round(AUTO_SCROLL_SPEED_PX * factor);
      }
      if (delta !== 0) {
        window.scrollBy(0, delta);
        updateActiveDragPosition(lastPointerRef.current.x, lastPointerRef.current.y);
      }
      autoScrollRafRef.current = window.requestAnimationFrame(step);
    };
    autoScrollRafRef.current = window.requestAnimationFrame(step);
  }, [updateActiveDragPosition]);

  const activateDrag = useCallback(
    (pending: PendingPressState, clientX: number, clientY: number) => {
      pending.activated = true;
      prevUserSelectRef.current = document.body.style.userSelect;
      prevWebkitUserSelectRef.current =
        (document.body.style as CSSStyleDeclaration & { webkitUserSelect?: string })
          .webkitUserSelect || '';
      document.body.style.userSelect = 'none';
      (document.body.style as CSSStyleDeclaration & { webkitUserSelect?: string }).webkitUserSelect =
        'none';
      window.getSelection()?.removeAllRanges();
      setMovingId(null);

      if (pending.pointerType === 'touch' && typeof navigator !== 'undefined' && navigator.vibrate) {
        try {
          navigator.vibrate(15);
        } catch {
          // Ignore browsers that block vibration
        }
      }

      lastPointerRef.current = { x: clientX, y: clientY };
      const hit = hitTestDropTarget(clientX, clientY);
      const next: ActiveDragState = {
        task: pending.task,
        pointerId: pending.pointerId,
        pointerType: pending.pointerType,
        clientX,
        clientY,
        grabOffsetX: pending.grabOffsetX,
        grabOffsetY: pending.grabOffsetY,
        cardWidth: pending.cardWidth,
        hoverQuadrant: hit.quadrant,
        dropIndex: hit.dropIndex,
      };
      activeDragRef.current = next;
      setDragState(next);
      startAutoScrollLoop();
    },
    [startAutoScrollLoop],
  );

  const commitDragDrop = useCallback(
    async (task: MatrixTask, targetQuadrant: QuadrantKey, dropIndex: number) => {
      const result = computeReorderUpdates(tasksRef.current, task.id, targetQuadrant, dropIndex);
      if (!result.changed || result.updates.length === 0) {
        return;
      }

      try {
        const batch = writeBatch(db);
        for (const u of result.updates) {
          const ref = doc(db, 'tasks', u.id);
          if (u.quadrantChanged) {
            batch.update(ref, {
              quadrant: u.quadrant,
              sortOrder: u.sortOrder,
              updatedAt: serverTimestamp(),
            });
          } else {
            batch.update(ref, {
              sortOrder: u.sortOrder,
              updatedAt: serverTimestamp(),
            });
          }
        }
        await batch.commit();

        void apiFetch(`/api/ms/tasks/${encodeURIComponent(task.id)}/sync`, {
          method: 'POST',
          body: JSON.stringify(
            result.quadrantChanged ? { quadrant: targetQuadrant } : { refreshOnly: true },
          ),
        }).catch(() => {
          // Keep drag responsive even if external sync is temporarily unavailable
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `tasks/${task.id}`);
      }
    },
    [],
  );

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const active = activeDragRef.current;
      if (active) {
        if (e.pointerId !== active.pointerId) return;
        updateActiveDragPosition(e.clientX, e.clientY);
        return;
      }

      const pending = pendingPressRef.current;
      if (!pending || e.pointerId !== pending.pointerId || pending.activated) return;

      const dx = e.clientX - pending.startX;
      const dy = e.clientY - pending.startY;
      const dist = Math.hypot(dx, dy);

      if (pending.pointerType === 'mouse') {
        if (dist >= MOUSE_DRAG_THRESHOLD_PX) {
          activateDrag(pending, e.clientX, e.clientY);
        }
      } else if (dist >= TOUCH_SCROLL_CANCEL_PX) {
        // User is scrolling the page before long-press finished; cancel drag cleanly
        cleanupDragSession();
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      const active = activeDragRef.current;
      if (active && e.pointerId === active.pointerId) {
        const droppedTask = active.task;
        const targetQuadrant = active.hoverQuadrant;
        const targetIndex = active.dropIndex;
        cleanupDragSession();
        if (targetQuadrant !== null && targetIndex !== null) {
          void commitDragDrop(droppedTask, targetQuadrant, targetIndex);
        }
        return;
      }
      const pending = pendingPressRef.current;
      if (pending && e.pointerId === pending.pointerId) {
        cleanupDragSession();
      }
    };

    const onPointerCancel = (e: PointerEvent) => {
      const active = activeDragRef.current;
      const pending = pendingPressRef.current;
      if (
        (active && e.pointerId === active.pointerId) ||
        (pending && e.pointerId === pending.pointerId)
      ) {
        cleanupDragSession();
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (activeDragRef.current) {
        e.preventDefault();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (activeDragRef.current || pendingPressRef.current)) {
        cleanupDragSession();
      }
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('keydown', onKeyDown);

    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('keydown', onKeyDown);
      cleanupDragSession();
    };
  }, [activateDrag, cleanupDragSession, commitDragDrop, updateActiveDragPosition]);

  const handleTaskPointerDown = (e: ReactPointerEvent<HTMLLIElement>, task: MatrixTask) => {
    if (editingId === task.id || busyTaskId === task.id) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest('button, input, textarea, a, select, label')) return;

    cleanupDragSession();

    const rect = e.currentTarget.getBoundingClientRect();
    const pending: PendingPressState = {
      task,
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      startX: e.clientX,
      startY: e.clientY,
      grabOffsetX: Math.min(Math.max(0, e.clientX - rect.left), rect.width),
      grabOffsetY: Math.min(Math.max(0, e.clientY - rect.top), rect.height),
      cardWidth: rect.width,
      activated: false,
    };
    pendingPressRef.current = pending;

    if (e.pointerType !== 'mouse') {
      longPressTimerRef.current = window.setTimeout(() => {
        if (pendingPressRef.current === pending && !pending.activated) {
          activateDrag(pending, pending.startX, pending.startY);
        }
      }, TOUCH_LONG_PRESS_MS);
    }
  };

  const handleToggleDone = async (task: MatrixTask) => {
    const nextCompleted = !task.completed;
    setBusyTaskId(task.id);
    try {
      await updateDoc(doc(db, 'tasks', task.id), {
        completed: nextCompleted,
        updatedAt: serverTimestamp(),
      });
      void apiFetch(`/api/ms/tasks/${encodeURIComponent(task.id)}/sync`, {
        method: 'POST',
        body: JSON.stringify({ completed: nextCompleted }),
      }).catch(() => {
        // Keep local completion responsive even if Microsoft/Telegram sync fails temporarily
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `tasks/${task.id}`);
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleSaveEdit = async (task: MatrixTask) => {
    const clean = editTitle.trim().slice(0, 300);
    if (!clean) {
      setEditingId(null);
      return;
    }
    setBusyTaskId(task.id);
    try {
      await updateDoc(doc(db, 'tasks', task.id), {
        title: clean,
        updatedAt: serverTimestamp(),
      });
      setEditingId(null);
      void apiFetch(`/api/ms/tasks/${encodeURIComponent(task.id)}/sync`, {
        method: 'POST',
        body: JSON.stringify({ title: clean }),
      }).catch(() => {
        // Non-blocking background sync
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `tasks/${task.id}`);
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleMoveQuadrant = async (task: MatrixTask, nextQuadrant: QuadrantKey) => {
    if (task.quadrant === nextQuadrant) {
      setMovingId(null);
      return;
    }
    setBusyTaskId(task.id);
    try {
      const targetCount = tasksRef.current.filter(
        (t) => t.quadrant === nextQuadrant && t.id !== task.id,
      ).length;
      setMovingId(null);
      await commitDragDrop(task, nextQuadrant, targetCount);
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleDeleteTask = async (task: MatrixTask) => {
    setBusyTaskId(task.id);
    try {
      await apiFetch(`/api/ms/tasks/${encodeURIComponent(task.id)}`, {
        method: 'DELETE',
      });
    } catch {
      try {
        await deleteDoc(doc(db, 'tasks', task.id));
      } catch (error) {
        handleFirestoreError(error, OperationType.DELETE, `tasks/${task.id}`);
      }
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleManualAdd = async (e: FormEvent, quadrant: QuadrantKey) => {
    e.preventDefault();
    const clean = newTaskTitle.trim().slice(0, 300);
    if (!clean) return;
    try {
      const qExisting = tasksRef.current.filter((t) => t.quadrant === quadrant);
      const maxOrder = qExisting.reduce(
        (max, t) =>
          typeof t.sortOrder === 'number' && Number.isFinite(t.sortOrder)
            ? Math.max(max, t.sortOrder)
            : max,
        -SORT_ORDER_STEP,
      );
      await addDoc(collection(db, 'tasks'), {
        userId,
        title: clean,
        quadrant,
        date: selectedDate,
        completed: false,
        source: 'manual',
        batchId: '',
        msTaskId: '',
        sortOrder: maxOrder + SORT_ORDER_STEP,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setNewTaskTitle('');
      setAddingQuadrant(null);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, 'tasks');
    }
  };

  const dailyPercent = tokens ? Math.min(100, Math.round((tokens.dailyRemaining / tokens.dailyLimit) * 100)) : 0;
  const weeklyPercent = tokens ? Math.min(100, Math.round((tokens.weeklyRemaining / tokens.weeklyLimit) * 100)) : 0;

  return (
    <div className="flex flex-col gap-[25px]">
      {/* Header row: Title, Date Navigation, Tokens Summary */}
      <div className="eisenhower-card p-[25px] flex flex-col gap-[20px]">
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-[20px]">
          <div className="flex flex-col gap-[10px]">
            <h1 className="text-[40px] font-bold leading-tight text-[#E5172B]">
              Mi matriz
            </h1>
            <div className="flex flex-wrap items-center gap-[15px]">
              <button
                type="button"
                onClick={() => onChangeDate(shiftIsoDate(selectedDate, -1))}
                aria-label="Día anterior"
                className="eisenhower-btn-outline px-[12px] flex items-center justify-center"
              >
                <ChevronLeft size={20} strokeWidth={2} />
              </button>
              <span className="text-[16px] text-white">
                {formatLongSpanishDate(selectedDate)}
              </span>
              <button
                type="button"
                onClick={() => onChangeDate(shiftIsoDate(selectedDate, 1))}
                aria-label="Día siguiente"
                className="eisenhower-btn-outline px-[12px] flex items-center justify-center"
              >
                <ChevronRight size={20} strokeWidth={2} />
              </button>
              {!isToday && (
                <button
                  type="button"
                  onClick={() => onChangeDate(todayIso)}
                  className="eisenhower-btn-outline px-[15px]"
                >
                  Hoy
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-[15px]">
            <button
              type="button"
              onClick={msConnected ? onExportMicrosoft : onGoToMicrosoft}
              disabled={msExporting || !msConfigured}
              aria-label="Enviar actividades pendientes a Microsoft To Do"
              className="eisenhower-btn px-[20px] flex items-center gap-[10px]"
            >
              <Send size={18} strokeWidth={2} />
              <span>
                {!msConfigured
                  ? 'Microsoft To Do: Falta configurar'
                  : msExporting
                    ? 'Enviando...'
                    : 'Enviar a Microsoft To Do'}
              </span>
            </button>
          </div>
        </div>

        {/* Token Progress Bars (Daily + Weekly) */}
        {tokens && (
          <div className="pt-[20px] border-t-2 border-[#E5172B]/40 grid grid-cols-1 md:grid-cols-2 gap-[20px]">
            <div className="flex flex-col gap-[8px]">
              <div className="flex items-center justify-between text-[16px] text-white tabular-nums">
                <span>
                  Tokens hoy ({tokens.plan === 'premium' || tokens.isAdmin ? 'Premium' : 'Gratis'})
                </span>
                <span>
                  {tokens.dailyRemaining} de {tokens.dailyLimit}
                </span>
              </div>
              <div
                className="w-full h-[12px] bg-black border-2 border-[#E5172B] rounded-[10px] overflow-hidden"
                role="progressbar"
                aria-valuenow={tokens.dailyRemaining}
                aria-valuemin={0}
                aria-valuemax={tokens.dailyLimit}
                aria-label="Tokens disponibles hoy"
              >
                <div
                  className="h-full bg-[#E5172B] transition-all duration-200"
                  style={{ width: `${dailyPercent}%` }}
                />
              </div>
              <span className="text-[14px] text-white/80">
                {formatResetTime(tokens.dailyResetAt)}
              </span>
            </div>

            <div className="flex flex-col gap-[8px]">
              <div className="flex items-center justify-between text-[16px] text-white tabular-nums">
                <span>Tokens esta semana</span>
                <span>
                  {tokens.weeklyRemaining} de {tokens.weeklyLimit}
                </span>
              </div>
              <div
                className="w-full h-[12px] bg-black border-2 border-[#E5172B] rounded-[10px] overflow-hidden"
                role="progressbar"
                aria-valuenow={tokens.weeklyRemaining}
                aria-valuemin={0}
                aria-valuemax={tokens.weeklyLimit}
                aria-label="Tokens disponibles esta semana"
              >
                <div
                  className="h-full bg-[#E5172B] transition-all duration-200"
                  style={{ width: `${weeklyPercent}%` }}
                />
              </div>
              <span className="text-[14px] text-white/80">
                {formatResetTime(tokens.weeklyResetAt)}
              </span>
            </div>
          </div>
        )}

        {outOfTokens && tokens && (
          <div className="border-2 border-[#E5172B] bg-black rounded-[15px] p-[20px] flex flex-col sm:flex-row sm:items-center justify-between gap-[15px]">
            <p className="text-[16px] text-white">
              Te quedaste sin tokens por ahora. Todavía puedes ver, editar, mover, completar, eliminar y exportar tus actividades.{' '}
              {formatResetTime(
                tokens.weeklyRemaining <= 0 ? tokens.weeklyResetAt : tokens.dailyResetAt,
              )}
              .
            </p>
            <button
              type="button"
              onClick={onGoToPlans}
              className="eisenhower-btn px-[20px] shrink-0"
            >
              Ver Premium
            </button>
          </div>
        )}

        {msStatusMessage && (
          <div
            role="status"
            className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] text-[16px] text-white"
          >
            {msStatusMessage}
          </div>
        )}

        {msErrorMessage && (
          <div
            role="alert"
            className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] flex flex-col sm:flex-row sm:items-center justify-between gap-[15px]"
          >
            <span className="text-[16px] text-white">{msErrorMessage}</span>
            <button
              type="button"
              onClick={onExportMicrosoft}
              disabled={msExporting}
              className="eisenhower-btn-outline px-[15px] shrink-0"
            >
              Reintentar
            </button>
          </div>
        )}
      </div>

      {/* 4 Quadrants Grid: 1 column on mobile, 2x2 on desktop */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-[20px]">
        {QUADRANT_ORDER.map((qKey) => {
          const meta = QUADRANT_META[qKey];
          const qTasks = tasks.filter((t) => t.quadrant === qKey).sort(compareMatrixTasks);
          const pendingCount = qTasks.filter((t) => !t.completed).length;
          const isDropTarget = dragState !== null && dragState.hoverQuadrant === qKey;
          const draggedSourceIndex =
            dragState && dragState.task.quadrant === qKey
              ? qTasks.findIndex((t) => t.id === dragState.task.id)
              : -1;
          const isNoOpHover =
            isDropTarget &&
            dragState.task.quadrant === qKey &&
            dragState.dropIndex !== null &&
            (dragState.dropIndex === draggedSourceIndex ||
              dragState.dropIndex === draggedSourceIndex + 1);
          const showIndicatorAt = (gapIndex: number) =>
            isDropTarget && !isNoOpHover && dragState.dropIndex === gapIndex;

          return (
            <section
              key={qKey}
              data-quadrant-drop={qKey}
              aria-label={meta.title}
              className={`eisenhower-card p-[25px] flex flex-col gap-[20px] min-h-[280px] transition-all duration-150 ${
                isDropTarget
                  ? 'border-[#FF3B4F] bg-[#9E0F1C]/20 shadow-[0_0_0_3px_#E5172B,0_0_24px_rgba(229,23,43,0.45)]'
                  : dragState
                    ? 'border-[#E5172B]/60'
                    : ''
              }`}
            >
              <div className="flex items-start justify-between gap-[15px] border-b-2 border-[#E5172B]/40 pb-[15px]">
                <div className="flex flex-col gap-[5px]">
                  <h2 className="text-[28px] font-bold leading-snug text-[#E5172B]">
                    {meta.title}
                  </h2>
                  <span className="text-[16px] text-white/80 tabular-nums">
                    {meta.subtitle} · {pendingCount} pendientes
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setAddingQuadrant(addingQuadrant === qKey ? null : qKey);
                    setNewTaskTitle('');
                  }}
                  aria-label={`Agregar actividad manual en ${meta.title}`}
                  className="eisenhower-btn-outline px-[12px] flex items-center justify-center shrink-0"
                >
                  <Plus size={20} strokeWidth={2} />
                </button>
              </div>

              {addingQuadrant === qKey && (
                <form
                  onSubmit={(e) => handleManualAdd(e, qKey)}
                  className="flex flex-col sm:flex-row gap-[15px]"
                >
                  <input
                    type="text"
                    value={newTaskTitle}
                    onChange={(e) => setNewTaskTitle(e.target.value)}
                    placeholder="Escribe una actividad (sin costo de tokens)"
                    maxLength={300}
                    autoFocus
                    className="eisenhower-input flex-1"
                  />
                  <div className="flex gap-[10px]">
                    <button type="submit" className="eisenhower-btn px-[15px]">
                      Guardar
                    </button>
                    <button
                      type="button"
                      onClick={() => setAddingQuadrant(null)}
                      aria-label="Cancelar"
                      className="eisenhower-btn-outline px-[12px] flex items-center justify-center"
                    >
                      <X size={18} strokeWidth={2} />
                    </button>
                  </div>
                </form>
              )}

              {qTasks.length === 0 ? (
                <div className="flex flex-col gap-[10px]">
                  {isDropTarget && (
                    <div
                      aria-hidden="true"
                      className="h-[4px] w-full rounded-full bg-[#E5172B] shadow-[0_0_10px_rgba(229,23,43,0.9)]"
                    />
                  )}
                  <p className="text-[16px] text-white/70 py-[15px]">
                    Sin actividades en esta categoría para este día.
                  </p>
                </div>
              ) : (
                <ul className="flex flex-col gap-[15px]">
                  {qTasks.map((task, taskIdx) => {
                    const isEditing = editingId === task.id;
                    const isMoving = movingId === task.id;
                    const isBusy = busyTaskId === task.id;
                    const isDraggingThis = dragState?.task.id === task.id;

                    return (
                      <li
                        key={task.id}
                        data-task-item={task.id}
                        onPointerDown={(e) => handleTaskPointerDown(e, task)}
                        onContextMenu={(e) => {
                          if (activeDragRef.current || pendingPressRef.current?.pointerType === 'touch') {
                            e.preventDefault();
                          }
                        }}
                        className={`relative bg-black border-2 rounded-[10px] p-[15px] flex flex-col gap-[12px] transition-opacity duration-150 [-webkit-touch-callout:none] ${
                          isEditing ? '' : 'cursor-grab active:cursor-grabbing'
                        } ${
                          isDraggingThis
                            ? 'opacity-35 border-dashed border-[#E5172B]'
                            : 'border-[#E5172B]/70'
                        }`}
                      >
                        {showIndicatorAt(taskIdx) && (
                          <div
                            aria-hidden="true"
                            className="pointer-events-none absolute -top-[10px] left-0 right-0 h-[4px] rounded-full bg-[#E5172B] shadow-[0_0_10px_rgba(229,23,43,0.9)]"
                          />
                        )}
                        {taskIdx === qTasks.length - 1 && showIndicatorAt(qTasks.length) && (
                          <div
                            aria-hidden="true"
                            className="pointer-events-none absolute -bottom-[10px] left-0 right-0 h-[4px] rounded-full bg-[#E5172B] shadow-[0_0_10px_rgba(229,23,43,0.9)]"
                          />
                        )}
                        {isEditing ? (
                          <div className="flex flex-col sm:flex-row gap-[10px]">
                            <input
                              type="text"
                              value={editTitle}
                              onChange={(e) => setEditTitle(e.target.value)}
                              maxLength={300}
                              autoFocus
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void handleSaveEdit(task);
                                if (e.key === 'Escape') setEditingId(null);
                              }}
                              className="eisenhower-input flex-1"
                            />
                            <div className="flex gap-[10px]">
                              <button
                                type="button"
                                onClick={() => void handleSaveEdit(task)}
                                disabled={isBusy}
                                aria-label="Guardar edición"
                                className="eisenhower-btn px-[15px]"
                              >
                                Guardar
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingId(null)}
                                aria-label="Cancelar edición"
                                className="eisenhower-btn-outline px-[12px] flex items-center justify-center"
                              >
                                <X size={18} strokeWidth={2} />
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex items-start justify-between gap-[15px]">
                            <div className="flex items-start gap-[15px] flex-1 min-w-0">
                              <button
                                type="button"
                                onClick={() => void handleToggleDone(task)}
                                disabled={isBusy}
                                aria-label={
                                  task.completed
                                    ? `Marcar como pendiente: ${task.title}`
                                    : `Marcar como hecha: ${task.title}`
                                }
                                className={`min-h-[44px] min-w-[44px] rounded-[10px] border-2 border-[#E5172B] flex items-center justify-center shrink-0 cursor-pointer ${
                                  task.completed ? 'bg-[#E5172B]' : 'bg-[#141414] hover:bg-[#9E0F1C]'
                                }`}
                              >
                                {task.completed ? (
                                  <Check size={20} strokeWidth={2.5} color="#FFFFFF" />
                                ) : (
                                  <Square size={18} strokeWidth={2} color="#FFFFFF" />
                                )}
                              </button>

                              <div className="flex flex-col gap-[4px] min-w-0 pt-[8px]">
                                <span
                                  className={`text-[16px] break-words ${
                                    task.completed ? 'line-through text-white/60' : 'text-white'
                                  }`}
                                >
                                  {task.title}
                                </span>
                                {task.msTaskId && (
                                  <span className="text-[13px] text-white/70">
                                    En Microsoft To Do
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="flex items-center gap-[8px] shrink-0">
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingId(task.id);
                                  setEditTitle(task.title);
                                  setMovingId(null);
                                }}
                                aria-label={`Editar actividad: ${task.title}`}
                                className="eisenhower-btn-outline px-[10px] flex items-center justify-center"
                              >
                                <Pencil size={18} strokeWidth={2} />
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setMovingId(isMoving ? null : task.id);
                                  setEditingId(null);
                                }}
                                aria-label={`Mover de categoría: ${task.title}`}
                                className="eisenhower-btn-outline px-[10px] flex items-center justify-center"
                              >
                                <ArrowRightLeft size={18} strokeWidth={2} />
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDeleteTask(task)}
                                disabled={isBusy}
                                aria-label={`Eliminar actividad: ${task.title}`}
                                className="eisenhower-btn-outline px-[10px] flex items-center justify-center"
                              >
                                <Trash2 size={18} strokeWidth={2} />
                              </button>
                            </div>
                          </div>
                        )}

                        {isMoving && (
                          <div className="pt-[10px] border-t-2 border-[#E5172B]/40 flex flex-col gap-[10px]">
                            <span className="text-[14px] text-white">Mover a otra categoría:</span>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-[10px]">
                              {QUADRANT_ORDER.filter((q) => q !== task.quadrant).map((targetQ) => (
                                <button
                                  key={targetQ}
                                  type="button"
                                  onClick={() => void handleMoveQuadrant(task, targetQ)}
                                  disabled={isBusy}
                                  className="eisenhower-btn-outline px-[12px] py-[8px] text-left text-[14px]"
                                >
                                  {QUADRANT_META[targetQ].title}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          );
        })}
      </div>

      {/* Floating preview while dragging an activity */}
      {dragState && (
        <div
          aria-hidden="true"
          className="fixed top-0 left-0 z-[70] pointer-events-none bg-black border-2 border-[#E5172B] rounded-[10px] p-[15px] shadow-[0_14px_34px_rgba(0,0,0,0.75),0_0_18px_rgba(229,23,43,0.45)] flex items-center gap-[15px] opacity-95"
          style={{
            width: `${Math.min(dragState.cardWidth, Math.max(220, window.innerWidth - 32))}px`,
            transform: `translate3d(${dragState.clientX - dragState.grabOffsetX}px, ${dragState.clientY - dragState.grabOffsetY}px, 0) scale(1.02)`,
          }}
        >
          <div
            className={`min-h-[36px] min-w-[36px] rounded-[10px] border-2 border-[#E5172B] flex items-center justify-center shrink-0 ${
              dragState.task.completed ? 'bg-[#E5172B]' : 'bg-[#141414]'
            }`}
          >
            {dragState.task.completed ? (
              <Check size={18} strokeWidth={2.5} color="#FFFFFF" />
            ) : (
              <Square size={16} strokeWidth={2} color="#FFFFFF" />
            )}
          </div>
          <span
            className={`text-[16px] break-words line-clamp-2 ${
              dragState.task.completed ? 'line-through text-white/60' : 'text-white'
            }`}
          >
            {dragState.task.title}
          </span>
        </div>
      )}
    </div>
  );
}
