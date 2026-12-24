// Done, Snooze and Undo tapped on a reminder in the phone's shade, on their way into the database.
// The phone hands each over once, so they're kept here until Amble has taken them: one tapped while
// the app was still starting, or was closed again right after, isn't lost.

export interface ShadeAction {
  id?: string;
  op: 'done' | 'reopen' | 'snooze';
  taskId?: string;
  reminderId?: string;
  /** For a snooze, when to show it again. */
  fireAt?: number;
  /** When it was tapped. */
  at?: number;
}

type Send = (path: string, init: RequestInit) => Promise<unknown>;

const KEY = 'amble.shade';

function waiting(): ShadeAction[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '[]') as ShadeAction[];
  } catch {
    return [];
  }
}

function keep(actions: ShadeAction[]) {
  try {
    if (actions.length) localStorage.setItem(KEY, JSON.stringify(actions));
    else localStorage.removeItem(KEY);
  } catch {
    // Without storage they still go in now, just not later.
  }
}

/** Turned down for good: a task that's gone, or a time that makes no sense. Trying again won't help. */
function refused(e: unknown) {
  const { status } = e as { status?: number };
  return status != null && status >= 400 && status < 500;
}

async function apply(a: ShadeAction, send: Send) {
  const headers = { 'Amble-Age': String(Math.max(0, Date.now() - (a.at || Date.now()))) };
  const complete = (done: boolean) => send(`/tasks/${a.taskId}/complete`, { method: 'POST', headers, body: JSON.stringify({ done }) });
  if (a.op === 'done' && a.taskId) await complete(true);
  else if (a.op === 'reopen' && a.taskId) await complete(false);
  else if (a.op === 'snooze' && a.fireAt) {
    const at = new Date(a.fireAt).toISOString();
    try {
      if (a.reminderId) return void (await send(`/reminders/${a.reminderId}/snooze`, { method: 'POST', headers, body: JSON.stringify({ at }) }));
    } catch (e) {
      // The reminder itself is gone (cleared elsewhere meanwhile): set one on the task instead.
      if (!refused(e)) throw e;
    }
    if (a.taskId) await send(`/tasks/${a.taskId}`, { method: 'PATCH', headers, body: JSON.stringify({ remindAt: at }) });
  }
}

/** Puts these into the database, after any left from before, in the order they were tapped. True if any went in. */
export async function takeShadeActions(tapped: ShadeAction[], send: Send): Promise<boolean> {
  let left = [...waiting(), ...tapped];
  keep(left);
  let any = false;
  while (left.length) {
    try {
      await apply(left[0]!, send);
      any = true;
    } catch (e) {
      if (!refused(e)) break;
    }
    left = left.slice(1);
    keep(left);
  }
  return any;
}
