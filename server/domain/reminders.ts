// Reminders: one notification about a task, at a time someone chose. They're personal: only the
// person who set one sees it on the task or gets the notification. Nothing in Amble sets one on
// its own.
import { and, asc, eq, gt, inArray, isNull, lte, or } from 'drizzle-orm';
import type { Db } from '../db/index.ts';
import { attachments, groups, listItems, members, reminders, series, subtasks, taskLinks, tasks, type Member, type Reminder, type Task } from '../db/schema.ts';
import { DomainError } from './household.ts';
import { currentDate, ruleDate } from './repeat.ts';
import { daysBetween } from '../lib/dates.ts';
import { reminderId } from '../lib/ids.ts';

export interface ReminderView {
  id: string;
  at: Date;
  /** When it went out; null while it's still to come. */
  sentAt: Date | null;
}

const MAX_AHEAD_MS = 2 * 366 * 24 * 60 * 60 * 1000;
// A picker rounds to the minute and a phone's clock can be a little off, so "now" counts.
const GRACE_MS = 2 * 60 * 1000;
// A repeating task's reminder that had already passed when its task came round. It doesn't go out
// this time, on any device, and it's only kept for `usualAt`, so the one after still has it.
const QUIET = new Date(0);

/** Each task's reminder for one person. */
export function remindersFor(db: Db, memberId: string, taskIds: string[]): Map<string, ReminderView> {
  if (taskIds.length === 0) return new Map();
  const rows = db
    .select()
    .from(reminders)
    .where(and(eq(reminders.memberId, memberId), inArray(reminders.taskId, taskIds), gt(reminders.fireAt, QUIET)))
    .all();
  return new Map(rows.map((r) => [r.taskId, { id: r.id, at: r.fireAt, sentAt: r.sentAt }]));
}

/** A change the app sends late (made offline) may name a time that has passed by now; it goes out straight away. */
function checkTime(at: Date, late = false) {
  if (Number.isNaN(at.getTime())) throw new DomainError("That isn't a time.");
  const now = Date.now();
  if (!late && at.getTime() < now - GRACE_MS) throw new DomainError('That time has already passed. Pick a later one.');
  if (at.getTime() > now + MAX_AHEAD_MS) throw new DomainError('A reminder can be at most two years ahead.');
}

/** Sets or moves a person's reminder on a task, or clears it with null. */
export function setReminder(db: Db, member: Member, taskId: string, at: Date | null, late = false) {
  if (at === null) {
    db.delete(reminders).where(and(eq(reminders.taskId, taskId), eq(reminders.memberId, member.id))).run();
    return;
  }
  checkTime(at, late);
  const usual = usualTime(db, member, taskId, at);
  db.insert(reminders)
    .values({ id: reminderId(taskId, member.id), taskId, memberId: member.id, fireAt: at, ...usual })
    .onConflictDoUpdate({ target: [reminders.taskId, reminders.memberId], set: { fireAt: at, ...usual, sentAt: null, outcome: null } })
    .run();
}

/**
 * What a new time on a repeating task's reminder means for the ones after it. Picked once this one
 * has gone out, it's a snooze, and they keep the time they had. Otherwise it's the time from now on.
 */
function usualTime(db: Db, member: Member, taskId: string, at: Date): Pick<Reminder, 'usualAt' | 'snoozed'> {
  const own = ownTime(db, member, taskId, at);
  const had = own && reminderOn(db, member, taskId);
  if (had && had.fireAt > QUIET && (had.snoozed || had.fireAt.getTime() <= Date.now())) return { usualAt: had.usualAt ?? had.fireAt, snoozed: true };
  return { usualAt: own?.getTime() === at.getTime() ? null : own, snoozed: false };
}

/** A repeating task's reminder time, counted from the day the task would be on if nobody had moved it. */
function ownTime(db: Db, member: Member, taskId: string, at: Date): Date | null {
  const row = db.select({ task: tasks, rule: series.rule }).from(tasks).innerJoin(series, eq(tasks.seriesId, series.id)).where(eq(tasks.id, taskId)).get();
  if (!row) return null;
  const on = currentDate(row.task, row.rule);
  const own = ruleDate(row.task, row.rule);
  return on && own ? laterBy(at, daysBetween(on, own), member.timezone) : at;
}

function reminderOn(db: Db, member: Member, taskId: string) {
  return db.select().from(reminders).where(and(eq(reminders.taskId, taskId), eq(reminders.memberId, member.id))).get();
}

/**
 * Puts a person's reminder back at the time it was waiting for before its task was skipped. The ones
 * after keep their usual time, and when that isn't this one's, on either day, this one was a snooze.
 */
export function putBackReminder(db: Db, member: Member, taskId: string, at: Date) {
  const had = reminderOn(db, member, taskId);
  if (!had) return setReminder(db, member, taskId, at);
  checkTime(at);
  const usualAt = had.usualAt ?? had.fireAt;
  const snoozed = ![at, ownTime(db, member, taskId, at)].some((t) => t?.getTime() === usualAt.getTime());
  db.update(reminders).set({ fireAt: at, usualAt, snoozed, sentAt: null, outcome: null }).where(eq(reminders.id, had.id)).run();
}

/**
 * Puts a reminder off for a while (by minutes or to a chosen time); it goes out again then.
 * Returns its task. A snooze applied late from the phone's shade may already be in the past.
 */
export function snoozeReminder(db: Db, member: Member, id: string, target: number | Date, late = false) {
  const row = db
    .select()
    .from(reminders)
    .where(and(eq(reminders.id, id), eq(reminders.memberId, member.id)))
    .get();
  if (!row) throw new DomainError('That reminder is gone.');
  const fireAt = target instanceof Date ? target : new Date(Date.now() + target * 60_000);
  checkTime(fireAt, late);
  db.update(reminders)
    .set({ fireAt, usualAt: row.usualAt ?? row.fireAt, snoozed: true, sentAt: null, outcome: null })
    .where(eq(reminders.id, id))
    .run();
  return row.taskId;
}

export interface ReminderTaskContext {
  groupName: string | null;
  isPrivate: boolean;
  listId: string | null;
  listName: string | null;
  listItems: string[];
  listCount: number;
  steps: string[];
  stepsTotal: number;
  stepsDone: number;
  fromName: string | null;
  linkUrl: string | null;
  linkTitle: string | null;
  photoFileId: string | null;
  photoHasPreview: boolean;
}

const PHOTO_MIME = /^image\/(png|jpeg|gif|webp|avif)$/;
const MAX_PREVIEW_LINES = 6;

function formatListItem(item: { name: string; quantity: string | null }) {
  return item.quantity ? `${item.name} (${item.quantity})` : item.name;
}

/**
 * Loads the extra context notifications show for a batch of tasks (group, steps, linked list
 * items, who handed it over, first link and first photo), respecting private groups and lists.
 */
export function reminderContextFor(db: Db, viewerId: string, rows: Task[]): Map<string, ReminderTaskContext> {
  const out = new Map<string, ReminderTaskContext>();
  if (rows.length === 0) return out;
  const taskIds = rows.map((t) => t.id);
  const groupIds = [...new Set(rows.flatMap((t) => [t.groupId, t.listId]).filter((x): x is string => x != null))];
  const creatorIds = [...new Set(rows.map((t) => t.createdById).filter((x): x is string => x != null && x !== viewerId))];

  const groupRows = groupIds.length ? db.select().from(groups).where(inArray(groups.id, groupIds)).all() : [];
  const groupById = new Map(groupRows.map((g) => [g.id, g]));

  const creatorRows = creatorIds.length ? db.select({ id: members.id, name: members.name }).from(members).where(inArray(members.id, creatorIds)).all() : [];
  const creatorById = new Map(creatorRows.map((m) => [m.id, m.name]));

  const subRows = db.select().from(subtasks).where(inArray(subtasks.taskId, taskIds)).orderBy(asc(subtasks.sortOrder)).all();
  const subsByTask = new Map<string, typeof subRows>();
  for (const s of subRows) subsByTask.set(s.taskId, [...(subsByTask.get(s.taskId) ?? []), s]);

  const visibleListIds = [
    ...new Set(
      rows
        .map((t) => t.listId)
        .filter((id): id is string => {
          if (!id) return false;
          const g = groupById.get(id);
          return g != null && (!g.privateTo || g.privateTo === viewerId);
        }),
    ),
  ];
  const itemRows = visibleListIds.length
    ? db
        .select({ groupId: listItems.groupId, name: listItems.name, quantity: listItems.quantity })
        .from(listItems)
        .where(and(inArray(listItems.groupId, visibleListIds), isNull(listItems.checkedAt)))
        .orderBy(asc(listItems.sortOrder), asc(listItems.createdAt))
        .all()
    : [];
  const itemsByList = new Map<string, { name: string; quantity: string | null }[]>();
  for (const item of itemRows) itemsByList.set(item.groupId, [...(itemsByList.get(item.groupId) ?? []), item]);

  const linkRows = db.select().from(taskLinks).where(inArray(taskLinks.taskId, taskIds)).orderBy(asc(taskLinks.createdAt)).all();
  const firstLinkByTask = new Map<string, (typeof linkRows)[number]>();
  for (const l of linkRows) if (!firstLinkByTask.has(l.taskId)) firstLinkByTask.set(l.taskId, l);

  const fileRows = db
    .select()
    .from(attachments)
    .where(and(inArray(attachments.taskId, taskIds), isNull(attachments.removedAt)))
    .orderBy(asc(attachments.createdAt))
    .all();
  const firstPhotoByTask = new Map<string, (typeof fileRows)[number]>();
  for (const f of fileRows) if (!firstPhotoByTask.has(f.taskId) && PHOTO_MIME.test(f.mime)) firstPhotoByTask.set(f.taskId, f);

  for (const task of rows) {
    const grp = task.groupId ? (groupById.get(task.groupId) ?? null) : null;
    const rawList = task.listId ? (groupById.get(task.listId) ?? null) : null;
    const list = rawList && (!rawList.privateTo || rawList.privateTo === viewerId) ? rawList : null;
    const subs = subsByTask.get(task.id) ?? [];
    const openSubs = subs.filter((s) => !s.done);
    const listOpen = list ? (itemsByList.get(list.id) ?? []) : [];
    const creator = task.createdById && task.createdById !== viewerId ? creatorById.get(task.createdById) : null;
    const link = firstLinkByTask.get(task.id) ?? null;
    const photo = firstPhotoByTask.get(task.id) ?? null;
    out.set(task.id, {
      groupName: grp?.name ?? null,
      isPrivate: Boolean(grp?.privateTo || list?.privateTo),
      listId: list?.id ?? null,
      listName: list?.name ?? null,
      listItems: listOpen.slice(0, MAX_PREVIEW_LINES).map(formatListItem),
      listCount: listOpen.length,
      steps: openSubs.slice(0, MAX_PREVIEW_LINES).map((s) => s.title),
      stepsTotal: subs.length,
      stepsDone: subs.length - openSubs.length,
      fromName: creator ? (creator.split(/\s+/)[0] ?? creator) : null,
      linkUrl: link?.url ?? null,
      linkTitle: link?.title ?? null,
      photoFileId: photo?.id ?? null,
      photoHasPreview: photo?.previewSha256 != null,
    });
  }
  return out;
}

/**
 * A person's reminders still to come, soonest first, on tasks that are still open. With `since`,
 * every one from then on, whether or not it has gone out here.
 */
export function upcomingReminders(db: Db, member: Member, since?: Date) {
  const rows = db
    .select({ id: reminders.id, at: reminders.fireAt, task: tasks })
    .from(reminders)
    .innerJoin(tasks, eq(reminders.taskId, tasks.id))
    .leftJoin(groups, eq(tasks.groupId, groups.id))
    .where(
      and(
        eq(reminders.memberId, member.id),
        since ? gt(reminders.fireAt, since) : and(isNull(reminders.sentAt), gt(reminders.fireAt, QUIET)),
        eq(tasks.status, 'open'),
        or(isNull(tasks.groupId), isNull(groups.privateTo), eq(groups.privateTo, member.id)),
      ),
    )
    .orderBy(asc(reminders.fireAt))
    .all();
  const ctx = reminderContextFor(
    db,
    member.id,
    rows.map((r) => r.task),
  );
  return rows.map(({ id, at, task }) => ({
    id,
    taskId: task.id,
    title: task.title,
    at,
    dueDate: task.dueDate,
    notes: task.notes,
    task,
    context: ctx.get(task.id)!,
  }));
}

/**
 * Every reminder for this person whose task is still open (including ones already shown), as
 * { id: fireAtMs }. Used by the phone to clear delivered notifications once a task is finished or
 * a reminder is moved elsewhere.
 */
export function openReminderTimes(db: Db, member: Member): Record<string, number> {
  const rows = db
    .select({ id: reminders.id, at: reminders.fireAt })
    .from(reminders)
    .innerJoin(tasks, eq(reminders.taskId, tasks.id))
    .leftJoin(groups, eq(tasks.groupId, groups.id))
    .where(
      and(
        eq(reminders.memberId, member.id),
        gt(reminders.fireAt, QUIET),
        eq(tasks.status, 'open'),
        or(isNull(tasks.groupId), isNull(groups.privateTo), eq(groups.privateTo, member.id)),
      ),
    )
    .all();
  return Object.fromEntries(rows.map((r) => [r.id, r.at.getTime()]));
}

/** Reminders whose time has come and that haven't gone out. */
export function dueReminders(db: Db, now = new Date()) {
  return db
    .select({ reminder: reminders, task: tasks, member: members })
    .from(reminders)
    .innerJoin(tasks, eq(reminders.taskId, tasks.id))
    .innerJoin(members, eq(reminders.memberId, members.id))
    .where(and(isNull(reminders.sentAt), gt(reminders.fireAt, QUIET), lte(reminders.fireAt, now)))
    .orderBy(asc(reminders.fireAt))
    .all();
}

export function markReminder(db: Db, id: string, outcome: 'sent' | 'no-device' | 'skipped' | 'failed') {
  db.update(reminders).set({ sentAt: new Date(), outcome }).where(eq(reminders.id, id)).run();
}

/** The same wall-clock time, some days later, in the person's timezone (so 6pm stays 6pm across a clock change). */
function laterBy(at: Date, days: number, timeZone: string) {
  return new Date(Temporal.Instant.fromEpochMilliseconds(at.getTime()).toZonedDateTimeISO(timeZone).add({ days }).epochMilliseconds);
}

function withZones(db: Db, taskId: string) {
  return db
    .select({ reminder: reminders, timezone: members.timezone })
    .from(reminders)
    .innerJoin(members, eq(reminders.memberId, members.id))
    .where(eq(reminders.taskId, taskId))
    .all();
}

/** A reminder's time once its repeating task is some days on, whatever it was snoozed to. */
function onBy({ reminder, timezone }: ReturnType<typeof withZones>[number], days: number) {
  const at = laterBy(reminder.usualAt ?? reminder.fireAt, days, timezone);
  return { ...(at.getTime() <= Date.now() ? { fireAt: QUIET, usualAt: at } : { fireAt: at, usualAt: null }), snoozed: false, sentAt: null, outcome: null };
}

/**
 * A repeating task's next one gets the reminders the last one had, as many days on as the task
 * moved: "the evening before bin day" stays the evening before.
 */
export function carryReminders(db: Db, fromTaskId: string, toTaskId: string, days: number) {
  for (const row of withZones(db, fromTaskId)) {
    const { memberId } = row.reminder;
    db.insert(reminders).values({ id: reminderId(toTaskId, memberId), taskId: toTaskId, memberId, ...onBy(row, days) }).onConflictDoNothing().run();
  }
}

/** Skipping or pausing a repeating task moves its reminders with it, ready to go out again. */
export function shiftReminders(db: Db, taskId: string, days: number) {
  for (const row of withZones(db, taskId)) db.update(reminders).set(onBy(row, days)).where(eq(reminders.id, row.reminder.id)).run();
}

/** Counts a repeating task's usual reminder times from another day, leaving this one's as they are. */
export function recountReminders(db: Db, taskId: string, days: number) {
  for (const { reminder, timezone } of withZones(db, taskId)) {
    db.update(reminders).set({ usualAt: laterBy(reminder.usualAt ?? reminder.fireAt, days, timezone) }).where(eq(reminders.id, reminder.id)).run();
  }
}

/**
 * Reads a time the way Claude or smart add gives it: "2026-10-16T18:00" in the person's
 * timezone, or a full ISO time with an offset.
 */
export function parseReminderTime(value: string, timeZone: string): Date {
  const v = value.trim().replace(' ', 'T');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) throw new DomainError(`"${value}" needs a date and a time, like 2026-10-16T18:00.`);
  try {
    if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(v)) return new Date(Temporal.Instant.from(v).epochMilliseconds);
    return new Date(Temporal.PlainDateTime.from(v).toZonedDateTime(timeZone).epochMilliseconds);
  } catch {
    throw new DomainError(`"${value}" isn't a time. Use YYYY-MM-DDTHH:MM, like 2026-10-16T18:00.`);
  }
}
