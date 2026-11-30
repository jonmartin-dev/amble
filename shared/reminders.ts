// Shared reminder notification shape and browser formatting used by both the server/worker and the web app.

/** Extra task context carried on a reminder notification for rich rendering on Android and web. */
export interface RichReminder {
  id: string;
  taskId: string;
  title: string;
  /** Epoch ms when the reminder fires (or fired). */
  at: number;
  /** Concise single-line summary shown when collapsed. */
  body: string | null;
  /** Short header context (e.g. "Home · 15 min" or "Errands · Must do"). */
  subText: string | null;
  /** Full trimmed notes (multi-line) for expanded view. */
  notes: string | null;
  /** Deadline wording for when the reminder shows ("Due today", "Due tomorrow", "Due Thu", "Due yesterday"). */
  dueLabel: string | null;
  /** Remaining open subtask titles (up to 6). */
  steps: string[];
  stepsTotal: number;
  stepsDone: number;
  /** Linked list for a trip task (e.g. Groceries for a Grocery run). */
  listId: string | null;
  listName: string | null;
  /** Open items on the linked list (up to 6). */
  listItems: string[];
  listCount: number;
  groupName: string | null;
  /** True when the task belongs to a private group, so its details stay off the lock screen. */
  isPrivate: boolean;
  estimateMinutes: number | null;
  mustDo: boolean;
  /** First name of the person who handed this task over, when someone else made it. */
  fromName: string | null;
  handedBackNote: string | null;
  linkUrl: string | null;
  linkTitle: string | null;
  /** First photo attachment on the task, for an expanded photo preview. */
  photoFileId: string | null;
  photoHasPreview: boolean;
  /** True for the sample notification from Settings, Notifications. */
  isTest?: boolean;
}

// A browser's notification has room for a few lines under its title.
const WEB_LINES = 3;

/** Multi-line body for browsers, which show only a title and body string. */
export function webReminderBody(r: RichReminder): string | undefined {
  const lines: string[] = [];
  const meta = [r.subText, r.dueLabel].filter(Boolean).join(' · ');
  if (meta) lines.push(meta);
  if (r.handedBackNote) lines.push(`"${r.handedBackNote}"`);
  if (r.listItems.length) {
    const shown = r.listItems.slice(0, WEB_LINES);
    const more = r.listCount - shown.length;
    lines.push(...shown.map((item) => `○ ${item}`));
    if (more > 0) lines.push(`+ ${more} more on ${r.listName ?? 'the list'}`);
  } else if (r.steps.length) {
    const shown = r.steps.slice(0, WEB_LINES);
    const more = r.stepsTotal - r.stepsDone - shown.length;
    lines.push(...shown.map((step) => `○ ${step}`));
    if (more > 0) lines.push(`+ ${more} more`);
  } else if (r.notes) {
    lines.push(r.notes.length > 180 ? `${r.notes.slice(0, 179)}…` : r.notes);
  }
  if (lines.length) return lines.join('\n');
  return r.body ?? undefined;
}
