import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api, ApiError, type Member, type Repeat, type Session, type Task, type TimeOfDay } from './api.ts';
import { dayLabel, reminderPhrase, todayIso } from './dates.ts';
import { editTask, findTask, groupName, memberName, newTask, putTask } from './local.ts';
import { useSnackbar } from './snackbar.tsx';
import { queue, wrote, type SentOp } from './sync.ts';

export interface NewTask {
  title: string;
  notes?: string | null;
  groupId?: string | null;
  assigneeId?: string | null;
  dueDate?: string | null;
  plannedDate?: string | null;
  timeOfDay?: TimeOfDay | null;
  mustDo?: boolean;
  estimateMinutes?: number | null;
  /** The list it's a trip for, like Groceries for a grocery run. */
  listId?: string | null;
  repeat?: Repeat | null;
  /** A reminder for whoever adds it, as an ISO time. */
  remindAt?: string | null;
}

export type TaskPatch = Partial<Omit<NewTask, 'assigneeId' | 'listId'>> & {
  addSubtasks?: string[];
  checkSubtasks?: string[];
  uncheckSubtasks?: string[];
  removeSubtasks?: string[];
  addLinks?: { url: string }[];
  removeLinks?: string[];
  repeat?: Repeat | null;
  pausedUntil?: string | null;
  /** Your reminder: an ISO time, or null to clear it. */
  remindAt?: string | null;
};

const post = <T,>(path: string, data: unknown) => api<T>(path, { method: 'POST', body: JSON.stringify(data) });

/** Every view a broad refresh (remote sync, background worker) can touch. */
export const TASK_VIEWS = ['today', 'tasks', 'task', 'load', 'groups', 'activity', 'stats', 'list', 'session', 'capacity', 'ai', 'briefing', 'gaps', 'reminders'];

/** Only the query keys affected by a batch of local writes, keeping unchanged tabs from refetching. */
export function viewsFor(ops: SentOp[]): { keys: string[]; phone: boolean } {
  const keys = new Set<string>();
  let phone = false;
  for (const op of ops) {
    if (op.path.startsWith('/lists/')) {
      for (const k of ['list', 'groups', 'activity']) keys.add(k);
    } else if (op.path === '/briefing/seen' || op.path === '/briefing/later') {
      keys.add('briefing');
    } else if (op.path === '/briefing/outlook') {
      for (const k of ['briefing', 'today', 'load', 'gaps']) keys.add(k);
      phone = true;
    } else if (op.path === '/me') {
      keys.add('session');
      const body = op.body && typeof op.body === 'object' ? (op.body as Record<string, unknown>) : null;
      if (body && ('capacity' in body || 'startMinutes' in body || 'dayFill' in body)) {
        for (const k of ['capacity', 'today', 'load', 'briefing', 'gaps']) keys.add(k);
        phone = true;
      }
      if (body && 'showStreaks' in body) keys.add('stats');
    } else if (op.path.startsWith('/files/')) {
      for (const k of ['task', 'tasks', 'today', 'activity', 'reminders']) keys.add(k);
      phone = true;
    } else if (op.path.startsWith('/tasks')) {
      for (const k of ['today', 'tasks', 'task', 'load', 'groups', 'activity', 'stats', 'briefing', 'gaps', 'reminders']) keys.add(k);
      if (op.path.endsWith('/complete')) keys.add('capacity');
      phone = true;
    } else {
      for (const k of TASK_VIEWS) keys.add(k);
      phone = true;
    }
  }
  return { keys: [...keys], phone };
}

export function refreshViews(qc: QueryClient, keys = TASK_VIEWS) {
  for (const key of keys) void qc.invalidateQueries({ queryKey: [key] });
}

/** Writes a change to the database on this device, after any made before it. The screen already shows it (local.ts). */
export function useSend() {
  return (method: 'POST' | 'PATCH' | 'DELETE', path: string, body: unknown, label: string) => void queue({ method, path, body, label });
}

/** Saves your own settings: on screen at once, then into the database on this device. */
export function useSaveMe() {
  const qc = useQueryClient();
  const send = useSend();
  return (patch: Partial<Pick<Member, 'theme' | 'capacity' | 'startMinutes' | 'dayFill' | 'showStreaks' | 'smartAdd'>>, label: string) => {
    qc.setQueryData<Session>(['session'], (s) => (s?.member ? { ...s, member: { ...s.member, ...patch } } : s));
    send('PATCH', '/me', patch, label);
  };
}

/** A patch as it lands on a cached task; new steps and links get ids here so later changes can name them. */
function patched(qc: QueryClient, t: Task, patch: TaskPatch, steps: { id: string; title: string }[], links: { id: string; url: string }[]): Partial<Task> {
  const scalar = Object.fromEntries(
    Object.entries(patch).filter(([k]) => !['addSubtasks', 'checkSubtasks', 'uncheckSubtasks', 'removeSubtasks', 'addLinks', 'removeLinks', 'remindAt'].includes(k)),
  ) as Partial<Task>;
  const checked = new Set(patch.checkSubtasks ?? []);
  const unchecked = new Set(patch.uncheckSubtasks ?? []);
  const removed = new Set(patch.removeSubtasks ?? []);
  const gone = new Set(patch.removeLinks ?? []);
  return {
    ...scalar,
    ...(patch.groupId !== undefined && { groupName: groupName(qc, patch.groupId) }),
    ...(patch.estimateMinutes !== undefined && { estimateSource: patch.estimateMinutes == null ? null : 'user' }),
    ...(patch.remindAt !== undefined && { reminder: patch.remindAt ? { id: t.reminder?.id ?? 'pending', at: patch.remindAt, sentAt: null } : null }),
    subtasks: [
      ...t.subtasks
        .filter((s) => !removed.has(s.id))
        .map((s) => (checked.has(s.id) ? { ...s, done: true } : unchecked.has(s.id) ? { ...s, done: false } : s)),
      ...steps.map((s) => ({ ...s, done: false })),
    ],
    links: [...t.links.filter((l) => !gone.has(l.id)), ...links.map((l) => ({ ...l, title: null }))],
  };
}

/**
 * Every task change. Each shows at once in every view (local.ts) and is written to the database on
 * this device, so it works the same offline. Completing, moving and removing offer Undo. Confirmations live
 * here, not on the screen that started them, so they still appear when that screen has gone away
 * (a swiped row, a closed task page).
 */
export function useTaskActions() {
  const qc = useQueryClient();
  const snack = useSnackbar();
  const send = useSend();

  const create = (t: NewTask) => {
    const id = crypto.randomUUID();
    const task = newTask(qc, { ...t, id, estimateSource: t.estimateMinutes != null ? 'user' : null });
    putTask(qc, null, task);
    send('POST', '/tasks', { ...t, id }, `Add ${t.title}`);
    return task;
  };

  const update = (id: string, patch: TaskPatch) => {
    const steps = (patch.addSubtasks ?? []).map((title) => ({ id: crypto.randomUUID(), title }));
    const links = (patch.addLinks ?? []).map((l) => ({ id: crypto.randomUUID(), url: l.url }));
    const change = editTask(qc, id, (t) => patched(qc, t, patch, steps, links));
    const body = { ...patch, ...(steps.length && { addSubtasks: steps }), ...(links.length && { addLinks: links }) };
    send('PATCH', `/tasks/${id}`, body, `Change ${change?.before.title ?? 'a task'}`);
  };

  /** Sets or clears your reminder, saying when it'll come. */
  const remind = (task: Task, at: Date | null) => {
    update(task.id, { remindAt: at ? at.toISOString() : null });
    snack({
      message: at ? `I'll remind you ${reminderPhrase(at)}` : 'Reminder cleared',
      action: { label: 'Undo', run: () => update(task.id, { remindAt: task.reminder && !task.reminder.sentAt ? task.reminder.at : null }) },
    });
  };

  const assign = (id: string, assigneeId: string | null, note?: string | null) => {
    const change = editTask(qc, id, () => ({ assigneeId, assigneeName: memberName(qc, assigneeId), handedBackNote: note?.trim() || null }));
    send('POST', `/tasks/${id}/assign`, { assigneeId, note }, `Hand over ${change?.before.title ?? 'a task'}`);
  };

  const setDone = (task: Task, done: boolean) => {
    editTask(qc, task.id, () => (done ? { status: 'done', completedAt: new Date().toISOString() } : { status: 'open', completedAt: null }));
    send('POST', `/tasks/${task.id}/complete`, { done }, `${done ? 'Finish' : 'Reopen'} ${task.title}`);
  };

  const complete = (task: Task, done = task.status !== 'done') => {
    setDone(task, done);
    if (done) snack({ message: `Done: ${task.title}`, action: { label: 'Undo', run: () => setDone(task, false) } });
  };

  const setPlanned = (task: Task, plannedDate: string | null) => {
    editTask(qc, task.id, () => ({ plannedDate }));
    send('POST', `/tasks/${task.id}/move`, { plannedDate }, `Move ${task.title}`);
  };

  const moveAll = (tasks: Task[], plannedDate: string | null, today: string) => {
    // Undo puts each back where it was, from the copy on screen when it was moved.
    const was = tasks.map((t) => findTask(qc, t.id) ?? t);
    for (const t of was) setPlanned(t, plannedDate);
    const where = plannedDate ? dayLabel(plannedDate, today, true) : 'the backlog';
    snack({
      message: tasks.length === 1 ? `Moved to ${where}` : `Moved ${tasks.length} tasks to ${where}`,
      action: { label: 'Undo', run: () => was.forEach((t) => setPlanned(t, t.plannedDate)) },
    });
  };

  /** Plans several tasks, each on its own day, with one Undo for all of them. */
  const planAll = (picks: { task: Task; date: string }[]) => {
    if (picks.length === 0) return;
    const was = picks.map((p) => findTask(qc, p.task.id) ?? p.task);
    picks.forEach((p, i) => setPlanned(was[i]!, p.date));
    snack({
      message: picks.length === 1 ? `Planned ${picks[0]!.task.title}` : `Planned ${picks.length} tasks`,
      action: { label: 'Undo', run: () => was.forEach((t) => setPlanned(t, t.plannedDate)) },
    });
  };

  const setArchived = (task: Task, archived: boolean) => {
    editTask(qc, task.id, (t) => ({ status: archived ? 'archived' : t.completedAt ? 'done' : 'open' }));
    send('POST', `/tasks/${task.id}/archive`, archived ? {} : { restore: true }, `${archived ? 'Remove' : 'Restore'} ${task.title}`);
  };

  const archive = (task: Task) => {
    setArchived(task, true);
    snack({ message: `Removed ${task.title}`, action: { label: 'Undo', run: () => setArchived(task, false) } });
  };

  const restore = (task: Task) => {
    setArchived(task, false);
    snack({ message: `${task.title} is back` });
  };

  // The database keeps where a skipped task was. Your own reminder goes with it if it was still to come.
  const unskip = useMutation({
    mutationFn: ({ id, reminder }: Task) => {
      const coming = reminder && !reminder.sentAt && new Date(reminder.at) > new Date();
      return post<{ task: Task }>(`/tasks/${id}/skip`, { undo: true, ...(coming && { remindAt: reminder.at }) }).then((r) => r.task);
    },
    onSuccess: (back, task) => {
      putTask(qc, findTask(qc, task.id) ?? task, back);
      wrote(`/tasks/${task.id}/skip`);
    },
    onError: (e: Error) => snack({ message: e.message || "Couldn't undo that." }),
    onSettled: () => refreshViews(qc),
  });

  // Skipping works out the next date from the repeat rule on the device's database.
  const skip = useMutation({
    mutationFn: (task: Task) => post<{ task: Task }>(`/tasks/${task.id}/skip`, {}).then((r) => r.task),
    onSuccess: (next, task) => {
      putTask(qc, findTask(qc, task.id) ?? task, next);
      wrote(`/tasks/${task.id}/skip`);
      snack({
        message: `Skipped. Next one ${next.plannedDate ?? next.dueDate ? dayLabel((next.plannedDate ?? next.dueDate)!, todayIso(), true) : 'later'}`,
        action: { label: 'Undo', run: () => unskip.mutate(task) },
      });
    },
    onError: (e: Error) => snack({ message: e.message || "Couldn't skip this task." }),
    onSettled: () => refreshViews(qc),
  });

  return {
    create,
    update,
    remind,
    assign,
    complete,
    move: (task: Task, plannedDate: string | null, today: string) => moveAll([task], plannedDate, today),
    moveAll,
    planAll,
    archive,
    restore,
    skip: (task: Task) => skip.mutate(task),
  };
}
