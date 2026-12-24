// Shows the reminders whose time has come, on the device that runs it. The scheduler runs it every minute.
import type { Db } from '../db/index.ts';
import type { Member, Task } from '../db/schema.ts';
import { dueReminders, markReminder, reminderContextFor, type ReminderTaskContext } from '../domain/reminders.ts';
import { daysBetween, planningDate } from '../lib/dates.ts';
import type { Push, RichReminder } from './devices.ts';

// Past this, the moment has gone (Amble wasn't open at the time), so it isn't shown late.
export const STALE_MS = 6 * 60 * 60 * 1000;
// Devices that couldn't be reached get another try each minute for this long.
const RETRY_FOR_MS = 30 * 60 * 1000;
const MAX_NOTES = 600;

export const SNOOZE_MINUTES = 60;

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A task's size as the app writes it: 45 min, 1 h, 1 h 30 min. */
function estimateLabel(minutes: number | null | undefined): string | null {
  if (!minutes || minutes <= 0) return null;
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)} h ${rest} min` : `${minutes / 60} h`;
}

/** Calm deadline phrase for the moment `at` when the reminder will show. */
export function dueLabelFor(dueDate: string | null | undefined, member: Member, at = new Date()): string | null {
  if (!dueDate) return null;
  const today = planningDate(member, Temporal.Instant.fromEpochMilliseconds(at.getTime()));
  const diff = daysBetween(today, dueDate);
  if (diff === 0) return 'Due today';
  if (diff === 1) return 'Due tomorrow';
  if (diff === -1) return 'Due yesterday';
  const d = Temporal.PlainDate.from(dueDate);
  if (diff > 1 && diff < 7) return `Due ${WEEKDAYS[d.dayOfWeek - 1]}`;
  return `Due ${MONTHS[d.month - 1]} ${d.day}`;
}

function firstNoteLine(notes: string | null | undefined): string | undefined {
  const note = notes
    ?.split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!note) return undefined;
  return note.length > 120 ? `${note.slice(0, 119)}…` : note;
}

function cleanNotes(notes: string | null | undefined): string | null {
  if (!notes) return null;
  const trimmed = notes.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!trimmed) return null;
  return trimmed.length > MAX_NOTES ? `${trimmed.slice(0, MAX_NOTES - 1)}…` : trimmed;
}

/**
 * Builds the full notification payload for a reminder at the moment `at` it will show: concise
 * collapsed body, short header context (`subText`), full notes, open steps, linked list preview,
 * and photo attachment id.
 */
export function richReminder(id: string, task: Task, ctx: ReminderTaskContext, member: Member, at = new Date()): RichReminder {
  const dueLabel = dueLabelFor(task.dueDate, member, at);
  const est = estimateLabel(task.estimateMinutes);
  const subParts = [
    ctx.groupName ?? (ctx.listName && ctx.listName !== task.title ? ctx.listName : null),
    task.mustDo ? 'Must do' : null,
    est,
    ctx.fromName ? `From ${ctx.fromName}` : null,
  ].filter((x): x is string => Boolean(x));
  const subText = subParts.length ? subParts.slice(0, 2).join(' · ') : null;

  const urgentDue = dueLabel === 'Due today' || dueLabel === 'Due tomorrow' ? dueLabel : null;
  const listSummary = ctx.listId && ctx.listName ? (ctx.listCount > 0 ? `${ctx.listCount} on ${ctx.listName}` : `Open ${ctx.listName}`) : null;
  const stepSummary = ctx.steps.length > 0 ? `${ctx.steps.length} ${ctx.steps.length === 1 ? 'step' : 'steps'} left` : null;
  const firstNote = firstNoteLine(task.notes);

  let body: string | null = null;
  if (urgentDue) {
    const extra = listSummary ?? stepSummary;
    body = extra ? `${urgentDue} · ${extra}` : urgentDue;
  } else if (task.handedBackNote) {
    const quote = task.handedBackNote.length > 100 ? `${task.handedBackNote.slice(0, 99)}…` : task.handedBackNote;
    body = ctx.fromName ? `${ctx.fromName}: "${quote}"` : `"${quote}"`;
  } else if (listSummary) {
    body = ctx.listItems.length ? `${listSummary}: ${ctx.listItems.slice(0, 3).join(', ')}` : listSummary;
  } else if (firstNote) {
    body = firstNote;
  } else if (stepSummary) {
    body = `${stepSummary}: ${ctx.steps[0]}`;
  } else if (dueLabel) {
    body = dueLabel;
  } else if (task.timeOfDay) {
    body = `Planned for this ${task.timeOfDay}`;
  }

  return {
    id,
    taskId: task.id,
    title: task.title,
    at: at.getTime(),
    body,
    subText,
    notes: cleanNotes(task.notes),
    dueLabel,
    steps: ctx.steps,
    stepsTotal: ctx.stepsTotal,
    stepsDone: ctx.stepsDone,
    listId: ctx.listId,
    listName: ctx.listName,
    listItems: ctx.listItems,
    listCount: ctx.listCount,
    groupName: ctx.groupName,
    isPrivate: ctx.isPrivate,
    estimateMinutes: task.estimateMinutes,
    mustDo: task.mustDo,
    fromName: ctx.fromName,
    handedBackNote: task.handedBackNote,
    linkUrl: ctx.linkUrl,
    linkTitle: ctx.linkTitle,
    photoFileId: ctx.photoFileId,
    photoHasPreview: ctx.photoHasPreview,
  };
}

export function createReminderSender(db: Db, push: Push, basePath: string) {
  return {
    /** Sends what's due; returns how many went out. */
    async run(now = new Date()) {
      let sent = 0;
      const due = dueReminders(db, now);
      const ready: typeof due = [];
      for (const entry of due) {
        const late = now.getTime() - entry.reminder.fireAt.getTime();
        if (entry.task.status !== 'open' || late > STALE_MS) {
          markReminder(db, entry.reminder.id, 'skipped');
          continue;
        }
        ready.push(entry);
      }
      // Load extra task context in one pass per member.
      const byMember = new Map<string, Task[]>();
      for (const { member, task } of ready) byMember.set(member.id, [...(byMember.get(member.id) ?? []), task]);
      const contexts = new Map<string, Map<string, ReminderTaskContext>>();
      for (const [memberId, memberTasks] of byMember) contexts.set(memberId, reminderContextFor(db, memberId, memberTasks));

      for (const { reminder, task, member } of ready) {
        const late = now.getTime() - reminder.fireAt.getTime();
        const ctx = contexts.get(member.id)!.get(task.id)!;
        const rich = richReminder(reminder.id, task, ctx, member, reminder.fireAt);
        const url = rich.listId ? `${basePath}/list/${rich.listId}` : `${basePath}/task/${task.id}`;
        const result = await push.sendTo(member.id, {
          title: task.title,
          body: rich.body ?? undefined,
          tag: reminder.id,
          url,
          actions: [
            { action: 'done', title: 'Done' },
            { action: 'snooze', title: 'Snooze 1 hour' },
          ],
          data: {
            kind: 'reminder',
            reminderId: reminder.id,
            taskId: task.id,
            listId: rich.listId,
            memberId: member.id,
            snoozeMinutes: SNOOZE_MINUTES,
            at: reminder.fireAt.getTime(),
          },
          rich,
        });
        if (result.sent > 0) {
          markReminder(db, reminder.id, 'sent');
          sent++;
        } else if (result.devices === result.gone) markReminder(db, reminder.id, 'no-device');
        else if (late > RETRY_FOR_MS) markReminder(db, reminder.id, 'failed');
      }
      return sent;
    },
  };
}
