import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeMonths, describeRepeat, type Repeat } from '../../shared/repeat.ts';
import { openDatabase, type Db } from '../db/index.ts';
import { members, type Member } from '../db/schema.ts';
import { seedStarterGroups } from '../db/seed.ts';
import { addDays, planningDate } from '../lib/dates.ts';
import { addAttachment } from './files.ts';
import type { Actor } from './household.ts';
import { anchorRule, cleanRepeat, firstOccurrence, matches, nextDate } from './repeat.ts';
import { dueReminders, openReminderTimes, snoozeReminder, upcomingReminders } from './reminders.ts';
import { archiveTasks, completeTasks, createTasks, getTask, listTasks, moveTasks, skipTask, unskipTask, updateTask } from './tasks.ts';

const weekly = (weekdays: number[], every = 1): Repeat => ({ mode: 'schedule', every, unit: 'week', weekdays });

describe('repeat dates', () => {
  // 2026-10-13 is a Tuesday.
  it('finds weekly and every-other-week days', () => {
    expect(firstOccurrence(weekly([7]), '2026-10-13', '2026-10-13')).toBe('2026-10-18');
    expect(firstOccurrence(weekly([2]), '2026-10-13', '2026-10-13')).toBe('2026-10-13');
    const biweekly = weekly([2, 5], 2);
    expect(['2026-10-13', '2026-10-16', '2026-10-20', '2026-10-27', '2026-10-30'].map((d) => matches(biweekly, '2026-10-13', d))).toEqual([
      true,
      true,
      false,
      true,
      true,
    ]);
  });

  it('handles month ends, nth weekdays and years', () => {
    const on31: Repeat = { mode: 'schedule', every: 1, unit: 'month', day: 31 };
    expect(nextDate(on31, '2026-01-31', '2026-01-31', '2026-01-31')).toBe('2026-02-28');
    const last: Repeat = { mode: 'schedule', every: 1, unit: 'month', day: -1 };
    expect(nextDate(last, '2026-10-31', '2026-10-31', '2026-10-31')).toBe('2026-11-30');
    const secondThursday: Repeat = { mode: 'schedule', every: 1, unit: 'month', nth: 2, weekday: 4 };
    expect(firstOccurrence(secondThursday, '2026-10-13', '2026-10-13')).toBe('2026-11-12');
    const lastFriday: Repeat = { mode: 'schedule', every: 1, unit: 'month', nth: -1, weekday: 5 };
    expect(firstOccurrence(lastFriday, '2026-10-13', '2026-10-13')).toBe('2026-10-30');
    const quarterly: Repeat = { mode: 'schedule', every: 3, unit: 'month', day: 1 };
    expect(nextDate(quarterly, '2026-01-01', '2026-01-01', '2026-01-05')).toBe('2026-04-01');
    const birthday = anchorRule({ mode: 'schedule', every: 1, unit: 'year' }, '2024-02-29');
    expect(nextDate(birthday, '2024-02-29', '2024-02-29', '2024-02-29')).toBe('2025-02-28');
  });

  it("doesn't stack up missed ones when finished late, or skip one when finished early", () => {
    const sundays = weekly([7]);
    // Due Sunday the 11th, finished Tuesday the 13th: next is Sunday the 18th, not the 11th again.
    expect(nextDate(sundays, '2026-10-04', '2026-10-11', '2026-10-13')).toBe('2026-10-18');
    // Due Sunday the 18th, finished early on the 13th: next is the 25th.
    expect(nextDate(sundays, '2026-10-04', '2026-10-18', '2026-10-13')).toBe('2026-10-25');
  });

  it('counts "after" rules from the day it was done, and waits out the off season and pauses', () => {
    const filter: Repeat = { mode: 'after', every: 3, unit: 'month' };
    expect(nextDate(filter, '2026-01-01', '2026-01-15', '2026-02-02')).toBe('2026-05-02');
    const mow: Repeat = { mode: 'schedule', every: 1, unit: 'week', weekdays: [6], months: [4, 5, 6, 7, 8, 9, 10] };
    expect(nextDate(mow, '2026-10-03', '2026-10-31', '2026-10-31')).toBe('2027-04-03');
    const haircut: Repeat = { mode: 'after', every: 6, unit: 'week', months: [3, 4, 5, 6, 7, 8, 9] };
    expect(nextDate(haircut, '2026-01-01', null, '2026-09-01')).toBe('2027-03-01');
    expect(nextDate(weekly([7]), '2026-10-04', '2026-10-11', '2026-10-11', '2026-11-01')).toBe('2026-11-01');
  });

  it('cleans rules and refuses broken ones', () => {
    expect(cleanRepeat({ mode: 'schedule', every: 1, unit: 'week', weekdays: [7, 3, 3, 9], months: [] })).toEqual(weekly([3, 7]));
    expect(cleanRepeat({ mode: 'after', every: 2, unit: 'week', weekdays: [1] })).toEqual({ mode: 'after', every: 2, unit: 'week' });
    expect(() => cleanRepeat({ mode: 'schedule', every: 0, unit: 'day' })).toThrow(/every/);
  });

  it('describes rules in plain words', () => {
    expect(describeRepeat(weekly([7]), null, 'en-US')).toBe('Every Sunday');
    expect(describeRepeat(weekly([1, 2, 3, 4, 5]), null, 'en-US')).toBe('Weekdays');
    expect(describeRepeat(weekly([1, 4], 2), null, 'en-US')).toBe('Every 2 weeks on Monday and Thursday');
    expect(describeRepeat({ mode: 'schedule', every: 1, unit: 'month', nth: 2, weekday: 4 }, null, 'en-US')).toBe('Monthly on the 2nd Thursday');
    expect(describeRepeat({ mode: 'schedule', every: 1, unit: 'month' }, '2026-10-01', 'en-US')).toBe('Monthly on the 1st');
    expect(describeRepeat({ mode: 'after', every: 3, unit: 'month' }, null, 'en-US')).toBe("3 months after it's done");
    expect(describeRepeat({ mode: 'schedule', every: 1, unit: 'year' }, '2026-03-14', 'en-US')).toBe('Every year on Mar 14');
    expect(describeRepeat({ ...weekly([6]), months: [4, 5, 6, 7, 8, 9, 10] }, null, 'en-US')).toBe('Every Saturday, Apr to Oct');
    expect(describeMonths([11, 12, 1, 2], 'en-US')).toBe('Nov to Feb');
  });
});

describe('repeating tasks', () => {
  let db: Db;
  let jon: Member;
  let asJon: Actor;
  let today: string;

  beforeEach(() => {
    db = openDatabase(':memory:');
    seedStarterGroups(db);
    jon = db.insert(members).values({ email: 'jon@example.com', name: 'Jon', timezone: 'America/Chicago' }).returning().get();
    asJon = { member: jon, via: 'app' };
    today = planningDate(jon);
  });

  const dow = () => Temporal.PlainDate.from(today).dayOfWeek;

  it('lands a new weekly task on its first day, and finishing it makes the next one', () => {
    const [task] = createTasks(db, asJon, [{ title: 'Water plants', subtasks: ['Ferns'], repeat: weekly([dow()]) }]);
    expect(task).toMatchObject({ plannedDate: today, repeat: { unit: 'week', weekdays: [dow()] } });
    updateTask(db, asJon, task!.id, { checkSubtasks: [task!.subtasks[0]!.id] });

    completeTasks(db, asJon, [task!.id]);
    const open = listTasks(db, jon, { query: 'Water' });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ plannedDate: addDays(today, 7), subtasks: [{ title: 'Ferns', done: false }] });
    expect(open[0]!.id).not.toBe(task!.id);

    // Undo takes the new one back, so there's still only one.
    completeTasks(db, asJon, [task!.id], false);
    expect(listTasks(db, jon, { query: 'Water' }).map((t) => t.id)).toEqual([task!.id]);
  });

  it('keeps an edited next one when the completion is undone', () => {
    const [task] = createTasks(db, asJon, [{ title: 'Bins out', plannedDate: today, repeat: { mode: 'schedule', every: 1, unit: 'day' } }]);
    completeTasks(db, asJon, [task!.id]);
    const next = listTasks(db, jon, { query: 'Bins' })[0]!;
    updateTask(db, asJon, next.id, { notes: 'Recycling too' });
    completeTasks(db, asJon, [task!.id], false);
    expect(listTasks(db, jon, { query: 'Bins' })).toHaveLength(2);
  });

  it('keeps a next one that has a photo of its own by then', () => {
    const photo = (name: string) => ({ name, mime: 'image/png', sha256: name.repeat(64).slice(0, 64), size: 10 });
    const [task] = createTasks(db, asJon, [{ title: 'Bins out', plannedDate: today, repeat: { mode: 'schedule', every: 1, unit: 'day' } }]);
    addAttachment(db, asJon, task!.id, photo('a'));
    const open = () => listTasks(db, jon, { query: 'Bins' });
    completeTasks(db, asJon, [task!.id]);
    expect(open()[0]!.files).toHaveLength(1);
    completeTasks(db, asJon, [task!.id], false);
    expect(open().map((t) => t.id)).toEqual([task!.id]);

    completeTasks(db, asJon, [task!.id]);
    addAttachment(db, asJon, open()[0]!.id, photo('b'));
    completeTasks(db, asJon, [task!.id], false);
    expect(open()).toHaveLength(2);
  });

  it('dates "after" ones from when they were done, and skips and pauses', () => {
    const [filter] = createTasks(db, asJon, [{ title: 'Furnace filter', repeat: { mode: 'after', every: 3, unit: 'month' } }]);
    expect(filter).toMatchObject({ plannedDate: null, dueDate: null });
    completeTasks(db, asJon, [filter!.id]);
    const next = listTasks(db, jon, { query: 'Furnace' })[0]!;
    expect(next.dueDate).toBe(Temporal.PlainDate.from(today).add({ months: 3 }).toString());
    // Three months on from the new date, not six from today: from November 29 that's February 28, then May 28.
    expect(skipTask(db, asJon, next.id).dueDate).toBe(Temporal.PlainDate.from(today).add({ months: 3 }).add({ months: 3 }).toString());

    const [chore] = createTasks(db, asJon, [{ title: 'Mop', plannedDate: today, repeat: weekly([dow()]) }]);
    expect(skipTask(db, asJon, chore!.id).plannedDate).toBe(addDays(today, 7));
    const paused = updateTask(db, asJon, chore!.id, { pausedUntil: addDays(today, 20) });
    expect(paused).toMatchObject({ plannedDate: addDays(today, 21), pausedUntil: addDays(today, 20) });
  });

  it('counts the next one from its own date, wherever it was moved', () => {
    const tomorrow = addDays(today, 1);
    const on = Temporal.PlainDate.from(tomorrow).dayOfWeek;
    // Tomorrow's, done today, isn't back tomorrow.
    const [early] = createTasks(db, asJon, [{ title: 'Mop', dueDate: addDays(today, 3), repeat: weekly([on]) }]);
    expect(early!.plannedDate).toBe(tomorrow);
    moveTasks(db, asJon, [early!.id], today);
    completeTasks(db, asJon, [early!.id]);
    expect(listTasks(db, jon, { query: 'Mop' })[0]).toMatchObject({ plannedDate: addDays(today, 8), dueDate: addDays(today, 10) });

    // Put back in the backlog and done from there, it keeps its deadline too.
    const [loose] = createTasks(db, asJon, [{ title: 'Dust', dueDate: addDays(today, 3), repeat: weekly([on]) }]);
    updateTask(db, asJon, loose!.id, { plannedDate: null });
    completeTasks(db, asJon, [loose!.id]);
    expect(listTasks(db, jon, { query: 'Dust' })[0]).toMatchObject({ plannedDate: addDays(today, 8), dueDate: addDays(today, 10) });

    // Skipping counts from there as well.
    const [skipped] = createTasks(db, asJon, [{ title: 'Sweep', repeat: weekly([on]) }]);
    moveTasks(db, asJon, [skipped!.id], today);
    expect(skipTask(db, asJon, skipped!.id).plannedDate).toBe(addDays(today, 8));
  });

  it('goes on from where it was when a skip is undone', () => {
    const [mop] = createTasks(db, asJon, [{ title: 'Mop', repeat: weekly([dow()]) }]);
    skipTask(db, asJon, mop!.id);
    expect(unskipTask(db, asJon, mop!.id)).toMatchObject({ plannedDate: today, movedFrom: null });
    completeTasks(db, asJon, [mop!.id]);
    const next = listTasks(db, jon, { query: 'Mop' })[0]!;
    expect(next.plannedDate).toBe(addDays(today, 7));
    // Moved since, it stays where it was put.
    skipTask(db, asJon, next.id);
    moveTasks(db, asJon, [next.id], addDays(today, 9));
    expect(() => unskipTask(db, asJon, next.id)).toThrow('has changed since');
  });

  it('skips on from the day one was put off to', () => {
    const put = (days: number) => {
      const [task] = createTasks(db, asJon, [{ title: 'Mop', repeat: weekly([dow()]) }]);
      moveTasks(db, asJon, [task!.id], addDays(today, days));
      return skipTask(db, asJon, task!.id).plannedDate;
    };
    expect(put(3)).toBe(addDays(today, 7));
    expect(put(7)).toBe(addDays(today, 14));
    expect(put(9)).toBe(addDays(today, 14));
  });

  it('puts the next deadline where it always is after this one was put off with its task', () => {
    const next = (title: string, ...moves: { plannedDate?: string; dueDate?: string }[]) => {
      const [task] = createTasks(db, asJon, [{ title, plannedDate: today, dueDate: addDays(today, 1), repeat: weekly([dow()]) }]);
      for (const m of moves) updateTask(db, asJon, task!.id, m);
      completeTasks(db, asJon, [task!.id]);
      const { plannedDate, dueDate } = listTasks(db, jon, { query: title })[0]!;
      return { plannedDate, dueDate };
    };
    const usual = { plannedDate: addDays(today, 7), dueDate: addDays(today, 8) };
    expect(next('Both at once', { plannedDate: addDays(today, 3), dueDate: addDays(today, 4) })).toEqual(usual);
    expect(next('Day then deadline', { plannedDate: addDays(today, 3) }, { dueDate: addDays(today, 4) })).toEqual(usual);
    expect(next('Deadline then day', { dueDate: addDays(today, 4) }, { plannedDate: addDays(today, 3) })).toEqual(usual);
    // The deadline alone is a new one for the ones after it too.
    expect(next('Deadline alone', { dueDate: addDays(today, 2) })).toEqual({ ...usual, dueDate: addDays(today, 9) });

    // Due by a day, put off, and planned ahead of that: the next one isn't planned after it's due.
    const [rent] = createTasks(db, asJon, [{ title: 'Rent', dueDate: today, repeat: { ...weekly([dow()]), on: 'due' } }]);
    updateTask(db, asJon, rent!.id, { dueDate: addDays(today, 4) });
    updateTask(db, asJon, rent!.id, { plannedDate: addDays(today, 2) });
    completeTasks(db, asJon, [rent!.id]);
    expect(listTasks(db, jon, { query: 'Rent' })[0]).toMatchObject({ dueDate: addDays(today, 7), plannedDate: addDays(today, 5) });
  });

  it("doesn't put a chore that's back after it's done on a day someone picked for the last one", () => {
    const [filter] = createTasks(db, asJon, [{ title: 'Filter', dueDate: addDays(today, 40), plannedDate: today, repeat: { mode: 'after', every: 3, unit: 'month' } }]);
    completeTasks(db, asJon, [filter!.id]);
    expect(listTasks(db, jon, { query: 'Filter' })[0]).toMatchObject({ plannedDate: null, dueDate: Temporal.PlainDate.from(today).add({ months: 3 }).toString() });
  });

  describe('reminders', () => {
    // Noon, so the times below are all still to come or all past, whenever this runs.
    beforeEach(() => {
      vi.useFakeTimers({ now: Temporal.PlainDate.from('2026-10-13').toZonedDateTime({ timeZone: 'America/Chicago', plainTime: '12:00' }).epochMilliseconds });
      today = planningDate(jon);
    });
    afterEach(() => vi.useRealTimers());

    const at = (date: string, hour: number) => new Date(Temporal.PlainDate.from(date).toZonedDateTime({ timeZone: jon.timezone, plainTime: { hour } }).epochMilliseconds);
    const later = (hours: number) => vi.setSystemTime(Date.now() + hours * 3_600_000);
    const open = (query: string) => listTasks(db, jon, { query })[0]!;
    const bins = () => createTasks(db, asJon, [{ title: 'Bins', repeat: weekly([dow()]), remindAt: at(today, 19) }])[0]!;

    it('come back at their usual time after a snooze', () => {
      const task = bins();
      later(8);
      snoozeReminder(db, jon, task.reminder!.id, 60);
      later(2);
      // Picking another time once it's gone out is a snooze too, however many times.
      updateTask(db, asJon, task.id, { remindAt: at(today, 23) });
      completeTasks(db, asJon, [task.id]);
      expect(open('Bins').reminder!.at).toEqual(at(addDays(today, 7), 19));
    });

    it('take a new time for good when it was changed before going out', () => {
      const task = bins();
      updateTask(db, asJon, task.id, { remindAt: at(today, 20) });
      completeTasks(db, asJon, [task.id]);
      expect(open('Bins').reminder!.at).toEqual(at(addDays(today, 7), 20));
    });

    it('take a new time for good on a moved task, however late it was moved', () => {
      const task = bins();
      later(24);
      moveTasks(db, asJon, [task.id], addDays(today, 2));
      updateTask(db, asJon, task.id, { remindAt: null });
      // Counted from bin day, these are both in the past, and neither has gone out.
      updateTask(db, asJon, task.id, { remindAt: at(addDays(today, 2), 18) });
      updateTask(db, asJon, task.id, { remindAt: at(addDays(today, 2), 19) });
      later(24);
      completeTasks(db, asJon, [task.id]);
      expect(open('Bins').reminder!.at).toEqual(at(addDays(today, 7), 19));
    });

    it('take a time picked after going out as a snooze on a task done early too', () => {
      const [task] = createTasks(db, asJon, [{ title: 'Bins', plannedDate: addDays(today, 3), repeat: weekly([dow() + 3]) }]);
      moveTasks(db, asJon, [task!.id], today);
      updateTask(db, asJon, task!.id, { remindAt: at(today, 18) });
      later(7);
      updateTask(db, asJon, task!.id, { remindAt: at(today, 21) });
      updateTask(db, asJon, task!.id, { remindAt: at(today, 22) });
      completeTasks(db, asJon, [task!.id]);
      expect(open('Bins').reminder!.at).toEqual(at(addDays(today, 10), 18));
    });

    it('come back at their usual time after a snooze to the same time tomorrow, changed again', () => {
      const task = bins();
      later(8);
      updateTask(db, asJon, task.id, { remindAt: at(addDays(today, 1), 19) });
      updateTask(db, asJon, task.id, { remindAt: at(addDays(today, 1), 21) });
      completeTasks(db, asJon, [task.id]);
      expect(open('Bins').reminder!.at).toEqual(at(addDays(today, 7), 19));
    });

    it('come back at their usual time when a snoozed one is skipped and the skip undone', () => {
      const task = bins();
      later(8);
      const snoozed = updateTask(db, asJon, task.id, { remindAt: at(today, 22) });
      skipTask(db, asJon, task.id);
      expect(unskipTask(db, asJon, task.id, snoozed.reminder!.at)).toMatchObject({ plannedDate: today, reminder: { at: at(today, 22) } });
      updateTask(db, asJon, task.id, { remindAt: at(today, 23) });
      completeTasks(db, asJon, [task.id]);
      expect(open('Bins').reminder!.at).toEqual(at(addDays(today, 7), 19));
    });

    it("keep to the rule's day when one is moved, with or without a new reminder", () => {
      const task = bins();
      moveTasks(db, asJon, [task.id], addDays(today, 1));
      completeTasks(db, asJon, [task.id]);
      const next = open('Bins');
      expect(next.reminder!.at).toEqual(at(addDays(today, 7), 19));
      updateTask(db, asJon, next.id, { plannedDate: addDays(today, 8), remindAt: at(addDays(today, 8), 20) });
      completeTasks(db, asJon, [next.id]);
      expect(open('Bins').reminder!.at).toEqual(at(addDays(today, 14), 20));
    });

    it('stay on the one after when finishing late means this one has passed', () => {
      const [task] = createTasks(db, asJon, [{ title: 'Bins', plannedDate: addDays(today, 1), repeat: weekly([dow() + 1]), remindAt: at(today, 19) }]);
      // Done the evening before the next one, an hour after its reminder would have gone out.
      later(7 * 24 + 8);
      completeTasks(db, asJon, [task!.id]);
      const next = open('Bins');
      // Nothing to show for this one, here or on another device, which can't tell what went out here.
      expect(next.reminder).toBeNull();
      expect(dueReminders(db).filter((r) => r.task.id === next.id)).toEqual([]);
      expect(upcomingReminders(db, jon)).toEqual([]);
      expect(upcomingReminders(db, jon, new Date(Date.now() - 6 * 3_600_000))).toEqual([]);
      expect(openReminderTimes(db, jon)).toEqual({});
      completeTasks(db, asJon, [next.id]);
      expect(open('Bins').reminder).toMatchObject({ at: at(addDays(today, 14), 19), sentAt: null });
    });

    it('take the time picked for one that had none coming', () => {
      const [task] = createTasks(db, asJon, [{ title: 'Bins', plannedDate: addDays(today, 1), repeat: weekly([dow() + 1]), remindAt: at(today, 19) }]);
      later(7 * 24 + 8);
      completeTasks(db, asJon, [task!.id]);
      updateTask(db, asJon, open('Bins').id, { remindAt: at(addDays(today, 8), 9) });
      completeTasks(db, asJon, [open('Bins').id]);
      expect(open('Bins').reminder!.at).toEqual(at(addDays(today, 15), 9));
    });

    it('go back with the task when a skip is undone', () => {
      const task = bins();
      moveTasks(db, asJon, [task.id], addDays(today, 1));
      const moved = updateTask(db, asJon, task.id, { remindAt: at(addDays(today, 1), 20) });
      expect(skipTask(db, asJon, task.id)).toMatchObject({ plannedDate: addDays(today, 7), reminder: { at: at(addDays(today, 7), 20) } });
      expect(unskipTask(db, asJon, task.id, moved.reminder!.at)).toMatchObject({ plannedDate: addDays(today, 1), reminder: { at: at(addDays(today, 1), 20) } });
      completeTasks(db, asJon, [task.id]);
      expect(open('Bins')).toMatchObject({ plannedDate: addDays(today, 7), reminder: { at: at(addDays(today, 7), 20) } });
      // One that had gone out already goes back too, without going out again.
      const next = open('Bins');
      later(7 * 24 + 9);
      skipTask(db, asJon, next.id);
      expect(unskipTask(db, asJon, next.id)).toMatchObject({ plannedDate: addDays(today, 7), reminder: null });
      expect(dueReminders(db).filter((r) => r.task.id === next.id)).toEqual([]);
    });

    it('still take a new time for good on a moved task after a skip is undone', () => {
      const task = bins();
      later(24);
      moveTasks(db, asJon, [task.id], addDays(today, 2));
      updateTask(db, asJon, task.id, { remindAt: null });
      const moved = updateTask(db, asJon, task.id, { remindAt: at(addDays(today, 2), 18) });
      skipTask(db, asJon, task.id);
      unskipTask(db, asJon, task.id, moved.reminder!.at);
      updateTask(db, asJon, task.id, { remindAt: at(addDays(today, 2), 19) });
      completeTasks(db, asJon, [task.id]);
      expect(open('Bins').reminder!.at).toEqual(at(addDays(today, 7), 19));
    });

    it('count from the day a moved task was on when its rule changes', () => {
      const task = bins();
      moveTasks(db, asJon, [task.id], addDays(today, 3));
      updateTask(db, asJon, task.id, { remindAt: at(addDays(today, 3), 18) });
      expect(updateTask(db, asJon, task.id, { repeat: weekly([dow() + 3]) }).reminder!.at).toEqual(at(addDays(today, 3), 18));
      completeTasks(db, asJon, [task.id]);
      expect(open('Bins')).toMatchObject({ plannedDate: addDays(today, 10), reminder: { at: at(addDays(today, 10), 18) } });
    });

    it("come with a chore that had no date of its own yet", () => {
      createTasks(db, asJon, [{ title: 'Plants', repeat: { mode: 'after', every: 3, unit: 'day' }, remindAt: at(today, 18) }]);
      completeTasks(db, asJon, [open('Plants').id]);
      expect(open('Plants').reminder!.at).toEqual(at(addDays(today, 3), 18));
    });

    it('wait out a pause with the task, and come back with it', () => {
      const task = bins();
      const until = addDays(today, 10);
      expect(updateTask(db, asJon, task.id, { pausedUntil: until })).toMatchObject({ plannedDate: addDays(today, 14), reminder: { at: at(addDays(today, 14), 19) } });
      // A shorter pause brings it nearer, and none at all brings it back to today.
      expect(updateTask(db, asJon, task.id, { pausedUntil: addDays(today, 5) })).toMatchObject({ plannedDate: addDays(today, 7) });
      expect(updateTask(db, asJon, task.id, { pausedUntil: null })).toMatchObject({ plannedDate: today, pausedUntil: null, reminder: { at: at(today, 19) } });
    });
  });

  it('ends a pause where the chore would have been, and leaves a day someone picked alone', () => {
    const [mop] = createTasks(db, asJon, [{ title: 'Mop', repeat: weekly([dow()]) }]);
    completeTasks(db, asJon, [mop!.id]);
    const next = listTasks(db, jon, { query: 'Mop' })[0]!;
    updateTask(db, asJon, next.id, { pausedUntil: addDays(today, 30) });
    // Today's is done, so it's back next week rather than today.
    expect(updateTask(db, asJon, next.id, { pausedUntil: null }).plannedDate).toBe(addDays(today, 7));

    updateTask(db, asJon, next.id, { pausedUntil: addDays(today, 30) });
    moveTasks(db, asJon, [next.id], addDays(today, 2));
    expect(updateTask(db, asJon, next.id, { pausedUntil: null }).plannedDate).toBe(addDays(today, 2));

    const [filter] = createTasks(db, asJon, [{ title: 'Filter', repeat: { mode: 'after', every: 3, unit: 'week' } }]);
    completeTasks(db, asJon, [filter!.id]);
    const due = listTasks(db, jon, { query: 'Filter' })[0]!;
    expect(updateTask(db, asJon, due.id, { pausedUntil: addDays(today, 60) }).dueDate).toBe(addDays(today, 60));
    expect(updateTask(db, asJon, due.id, { pausedUntil: null }).dueDate).toBe(addDays(today, 21));
  });

  it('ends a pause on one that was never done, and starts later, back where it was', () => {
    const later = addDays(today, 28);
    const [filter, lesson, loose] = createTasks(db, asJon, [
      { title: 'Filter', dueDate: later, repeat: { mode: 'after', every: 3, unit: 'month' } },
      { title: 'Class', plannedDate: later, dueDate: addDays(later, 2), repeat: weekly([dow()]) },
      { title: 'Drains', repeat: { mode: 'after', every: 1, unit: 'year' } },
    ]);
    for (const task of [filter!, lesson!, loose!]) {
      updateTask(db, asJon, task.id, { pausedUntil: addDays(today, 60) });
      // Longer, then over.
      expect(updateTask(db, asJon, task.id, { pausedUntil: addDays(today, 90) })).not.toMatchObject({ plannedDate: task.plannedDate, dueDate: task.dueDate });
      expect(updateTask(db, asJon, task.id, { pausedUntil: null })).toMatchObject({ plannedDate: task.plannedDate, dueDate: task.dueDate, movedFrom: null });
    }
  });

  it('changes and stops a repeat, and archiving the open one ends it', () => {
    const [task] = createTasks(db, asJon, [{ title: 'Call Mom', plannedDate: today }]);
    expect(task!.repeat).toBeNull();
    const repeating = updateTask(db, asJon, task!.id, { repeat: weekly([7]) });
    expect(repeating.repeat).toMatchObject({ weekdays: [7] });
    expect(updateTask(db, asJon, task!.id, { repeat: null }).repeat).toBeNull();
    completeTasks(db, asJon, [task!.id]);
    expect(listTasks(db, jon, { query: 'Mom' })).toHaveLength(0);

    const [gone] = createTasks(db, asJon, [{ title: 'Old chore', repeat: weekly([1]) }]);
    archiveTasks(db, asJon, [gone!.id]);
    expect(getTask(db, jon, gone!.id).status).toBe('archived');
    expect(listTasks(db, jon, { query: 'Old' })).toHaveLength(0);
  });
});
