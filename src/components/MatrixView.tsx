import { useState, type FormEvent } from 'react';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  serverTimestamp,
  updateDoc,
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

  const todayIso = getTodayLocalIso();
  const isToday = selectedDate === todayIso;
  const outOfTokens = Boolean(tokens && (tokens.dailyRemaining <= 0 || tokens.weeklyRemaining <= 0));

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
      await updateDoc(doc(db, 'tasks', task.id), {
        quadrant: nextQuadrant,
        updatedAt: serverTimestamp(),
      });
      setMovingId(null);
      void apiFetch(`/api/ms/tasks/${encodeURIComponent(task.id)}/sync`, {
        method: 'POST',
        body: JSON.stringify({ quadrant: nextQuadrant }),
      }).catch(() => {
        // Non-blocking background sync
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `tasks/${task.id}`);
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
      await addDoc(collection(db, 'tasks'), {
        userId,
        title: clean,
        quadrant,
        date: selectedDate,
        completed: false,
        source: 'manual',
        batchId: '',
        msTaskId: '',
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
          const qTasks = tasks.filter((t) => t.quadrant === qKey);
          const pendingCount = qTasks.filter((t) => !t.completed).length;

          return (
            <section
              key={qKey}
              aria-label={meta.title}
              className="eisenhower-card p-[25px] flex flex-col gap-[20px] min-h-[280px]"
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
                <p className="text-[16px] text-white/70 py-[15px]">
                  Sin actividades en esta categoría para este día.
                </p>
              ) : (
                <ul className="flex flex-col gap-[15px]">
                  {qTasks.map((task) => {
                    const isEditing = editingId === task.id;
                    const isMoving = movingId === task.id;
                    const isBusy = busyTaskId === task.id;

                    return (
                      <li
                        key={task.id}
                        className="bg-black border-2 border-[#E5172B]/70 rounded-[10px] p-[15px] flex flex-col gap-[12px]"
                      >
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
    </div>
  );
}
