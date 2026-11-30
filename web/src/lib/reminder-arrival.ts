// Tracks when a person opened a task or linked list by tapping a reminder notification, so that
// screen can show a calm Done / Snooze / Move bar right at the top.
import { useSyncExternalStore } from 'react';

export interface ReminderArrival {
  taskId: string;
  reminderId: string | null;
  listId: string | null;
}

let current: ReminderArrival | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

/** Records that the user just arrived from tapping a reminder notification. */
export function setReminderArrival(arrival: ReminderArrival | null) {
  current = arrival;
  emit();
}

/** Clears the arrival banner once dismissed or acted upon. */
export function clearReminderArrival(taskId?: string) {
  if (!current || (taskId && current.taskId !== taskId)) return;
  current = null;
  emit();
}

/** Reads arrival details encoded in the initial URL (e.g. a new browser window opened from a web notification). */
export function readInitialReminderArrival(pathname: string, search: string): ReminderArrival | null {
  if (!search) return null;
  const params = new URLSearchParams(search);
  if (params.get('from') !== 'reminder') return null;
  const reminderId = params.get('reminder');
  if (pathname.startsWith('/task/')) {
    const taskId = pathname.slice('/task/'.length).split('/')[0];
    if (taskId) return { taskId, reminderId, listId: null };
  } else if (pathname.startsWith('/list/')) {
    const listId = pathname.slice('/list/'.length).split('/')[0];
    const taskId = params.get('task');
    if (listId && taskId) return { taskId, reminderId, listId };
  }
  return null;
}

export function useReminderArrival() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}
