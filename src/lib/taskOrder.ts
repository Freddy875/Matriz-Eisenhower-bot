import type { QuadrantKey } from '../config/tokens';

export interface OrderableTask {
  id: string;
  quadrant: QuadrantKey;
  sortOrder?: number;
  createdAtMs?: number;
}

export interface TaskReorderUpdate {
  id: string;
  quadrant: QuadrantKey;
  sortOrder: number;
  quadrantChanged: boolean;
}

export interface TaskReorderResult {
  changed: boolean;
  quadrantChanged: boolean;
  updates: TaskReorderUpdate[];
}

export const SORT_ORDER_STEP = 1000;

export function compareMatrixTasks(a: OrderableTask, b: OrderableTask): number {
  const aHas = typeof a.sortOrder === 'number' && Number.isFinite(a.sortOrder);
  const bHas = typeof b.sortOrder === 'number' && Number.isFinite(b.sortOrder);

  if (aHas && bHas) {
    if (a.sortOrder! !== b.sortOrder!) {
      return a.sortOrder! - b.sortOrder!;
    }
  } else if (aHas !== bHas) {
    return aHas ? -1 : 1;
  }

  const aCreated = typeof a.createdAtMs === 'number' && Number.isFinite(a.createdAtMs) ? a.createdAtMs : 0;
  const bCreated = typeof b.createdAtMs === 'number' && Number.isFinite(b.createdAtMs) ? b.createdAtMs : 0;
  if (aCreated !== bCreated) {
    return aCreated - bCreated;
  }

  return a.id.localeCompare(b.id);
}

/**
 * Computes minimal Firestore updates needed to move `draggedId` into `targetQuadrant`
 * at gap index `rawDropIndex` (0 = before first task, N = after last task).
 */
export function computeReorderUpdates(
  allTasks: OrderableTask[],
  draggedId: string,
  targetQuadrant: QuadrantKey,
  rawDropIndex: number,
): TaskReorderResult {
  const dragged = allTasks.find((t) => t.id === draggedId);
  if (!dragged) {
    return { changed: false, quadrantChanged: false, updates: [] };
  }

  const sourceQuadrant = dragged.quadrant;
  const quadrantChanged = sourceQuadrant !== targetQuadrant;

  const sourceList = allTasks
    .filter((t) => t.quadrant === sourceQuadrant)
    .sort(compareMatrixTasks);
  const sourceIndex = sourceList.findIndex((t) => t.id === draggedId);

  const targetWithoutDragged = allTasks
    .filter((t) => t.quadrant === targetQuadrant && t.id !== draggedId)
    .sort(compareMatrixTasks);

  let insertIndex = rawDropIndex;
  if (!quadrantChanged && sourceIndex >= 0 && rawDropIndex > sourceIndex) {
    insertIndex = rawDropIndex - 1;
  }
  insertIndex = Math.max(0, Math.min(insertIndex, targetWithoutDragged.length));

  if (!quadrantChanged && sourceIndex === insertIndex) {
    return { changed: false, quadrantChanged: false, updates: [] };
  }

  const nextTargetList: OrderableTask[] = [
    ...targetWithoutDragged.slice(0, insertIndex),
    dragged,
    ...targetWithoutDragged.slice(insertIndex),
  ];

  const updates: TaskReorderUpdate[] = [];

  nextTargetList.forEach((task, idx) => {
    const nextOrder = idx * SORT_ORDER_STEP;
    const isDragged = task.id === draggedId;
    const taskQuadrantChanged = isDragged && quadrantChanged;
    const currentOrder =
      typeof task.sortOrder === 'number' && Number.isFinite(task.sortOrder)
        ? task.sortOrder
        : undefined;

    if (taskQuadrantChanged || currentOrder !== nextOrder) {
      updates.push({
        id: task.id,
        quadrant: targetQuadrant,
        sortOrder: nextOrder,
        quadrantChanged: taskQuadrantChanged,
      });
    }
  });

  if (quadrantChanged) {
    const remainingSource = sourceList.filter((t) => t.id !== draggedId);
    remainingSource.forEach((task, idx) => {
      const nextOrder = idx * SORT_ORDER_STEP;
      const currentOrder =
        typeof task.sortOrder === 'number' && Number.isFinite(task.sortOrder)
          ? task.sortOrder
          : undefined;
      if (currentOrder !== nextOrder) {
        updates.push({
          id: task.id,
          quadrant: sourceQuadrant,
          sortOrder: nextOrder,
          quadrantChanged: false,
        });
      }
    });
  }

  return {
    changed: updates.length > 0,
    quadrantChanged,
    updates,
  };
}
