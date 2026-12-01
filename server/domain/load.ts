import { and, between, eq, gte, isNotNull, lt } from 'drizzle-orm';
import { loadLevel as sharedLoadLevel, type LoadLevel } from '../../shared/load.ts';
import type { Db } from '../db/index.ts';
import { activity, dayRecords, tasks, type DayRecord, type Member } from '../db/schema.ts';
import { addDays, dateOf, dateRange, daysBetween, planningDate, planningDayStart, weekday } from '../lib/dates.ts';
import { busyByDay, usualFromBusy, WAKING_MINUTES } from './events.ts';
import { DomainError } from './household.ts';
import { listTasks } from './tasks.ts';

// Capacity starts at what someone said a usual weekday has, or at these defaults, and is learned
// from what each member finishes. Anyone can pin their own number per weekday in Settings, which
// wins over what was learned. The defaults are about what time-use surveys find people spend on
// all household work, cooking included, so a plan errs light rather than heavy.
export const DEFAULT_ESTIMATE_MINUTES = 30;
export const DEFAULT_CAPACITY = { weekday: 120, weekend: 180 };
// Weekends start this much above what someone said a weekday has.
const WEEKEND_EXTRA = 60;
export const MAX_CAPACITY_MINUTES = 720;
// How full someone likes their days: "plan my week" fills days to `plan` of their room, and a day
// reads as Full from `full` of it. Packed fills a day all the way but turns Full a little before.
export const DAY_FILL = {
  roomy: { plan: 0.7, full: 0.7 },
  balanced: { plan: 0.85, full: 0.85 },
  packed: { plan: 1, full: 0.95 },
} as const;
export type DayFill = keyof typeof DAY_FILL;
// A rough day keeps this share of its room, and a lighter one gets this much.
const OUTLOOK_SHARE = { rough: 0.6, lighter: 1.25 };
const LEARN_WEEKS = 12;
// This many same-weekday samples (about six weeks of use) and the default no longer counts.
const FULL_WEIGHT_SAMPLES = 6;
// Learning never takes a day below half its starting point: a few quiet weeks shouldn't turn an
// ordinary plan into "Too much". Pinning a number (0 for a day off) is how to go lower.
const MIN_LEARNED_SHARE = 0.5;
const MAX_RANGE_DAYS = 62;
// A day's room for tasks shrinks and grows with its free waking time, compared with a usual day
// for that weekday: a standing work schedule changes nothing, a dentist visit and a dinner take
// about a fifth off, and a calendar busy all day leaves none. A lighter day than usual gives some
// back, up to half again the day's room.
const MAX_ROOM_SHARE = 1.5;
// Below this much free time a day's share of room stops growing, so a near-full usual day can't
// turn a quiet one into a huge number.
const MIN_FREE_MINUTES = 60;

/** How a day's free waking time compares with a usual one: 1 is usual, 0.5 is half as much. */
function freeShare(busyMinutes: number, usualMinutes: number) {
  const free = Math.max(WAKING_MINUTES - busyMinutes, 0);
  return free / Math.max(WAKING_MINUTES - usualMinutes, MIN_FREE_MINUTES);
}

export type { LoadLevel };

export interface DayLoad {
  date: string;
  weekday: string;
  tasks: number;
  mustDo: number;
  plannedMinutes: number;
  /** Tasks with no estimate, counted at the default. */
  guessed: number;
  /** Room for tasks, after the calendar. */
  capacityMinutes: number;
  /** Room for tasks on an ordinary day like this one: pinned, learned or the default. */
  baseCapacityMinutes: number;
  /** Busy calendar time (7am to 10pm, overlaps counted once) and how many busy events. */
  eventMinutes: number;
  events: number;
  /** Busy calendar time on a usual day like this weekday. */
  usualEventMinutes: number;
  /** The share of the room where the day reads as Full, from how full they like their days. */
  fullAt: number;
  level: LoadLevel;
}

/** Where a weekday's capacity starts: what they said a usual weekday has (weekends an hour more), or the default. */
export function defaultCapacity(isoWeekday: number, member?: Partial<Pick<Member, 'startMinutes'>> | null) {
  const weekend = isoWeekday >= 6;
  if (member?.startMinutes != null) return member.startMinutes + (weekend ? WEEKEND_EXTRA : 0);
  return weekend ? DEFAULT_CAPACITY.weekend : DEFAULT_CAPACITY.weekday;
}

/** How someone said each day between two dates was looking, for the days they said. */
export function outlooks(db: Db, memberId: string, start: string, end: string): Map<string, NonNullable<DayRecord['outlook']>> {
  const said = db
    .select({ date: dayRecords.date, outlook: dayRecords.outlook })
    .from(dayRecords)
    .where(and(eq(dayRecords.memberId, memberId), between(dayRecords.date, start, end), isNotNull(dayRecords.outlook)))
    .all();
  return new Map(said.map((d) => [d.date, d.outlook!]));
}

export interface LearnedDay {
  /** ISO weekday, 1 is Monday. */
  weekday: number;
  minutes: number;
  /** Days of this weekday the member used Amble in the window. */
  samples: number;
  /** How much of `minutes` comes from history rather than the default, 0 to 1. */
  confidence: number;
}

function percentile(values: number[], p: number) {
  const sorted = [...values].sort((a, b) => a - b);
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  return sorted[lo]! + (sorted[Math.ceil(i)]! - sorted[lo]!) * (i - lo);
}

function learnedWithUsual(db: Db, member: Member, today: string): { learned: LearnedDay[]; usual: Map<number, number> } {
  const start = addDays(today, -LEARN_WEEKS * 7);
  const yesterday = addDays(today, -1);
  // A day with more on the calendar than usual left less room for tasks, so what got done counts
  // as if it had been an ordinary day (scaled up, at most double); a lighter one, the other way.
  const busy = busyByDay(db, member, start, yesterday);
  const usual = usualFromBusy(busy, today);
  // A day they said was rough or lighter than usual says nothing about an ordinary one.
  const unusual = outlooks(db, member.id, start, yesterday);
  const from = planningDayStart(member, start);
  const until = planningDayStart(member, today);
  const active = new Set(
    db
      .select({ at: activity.createdAt })
      .from(activity)
      .where(and(eq(activity.memberId, member.id), gte(activity.createdAt, from), lt(activity.createdAt, until)))
      .all()
      .map((a) => dateOf(member, a.at)),
  );
  const finished = new Map<string, number>();
  for (const t of db
    .select({ at: tasks.completedAt, minutes: tasks.estimateMinutes })
    .from(tasks)
    .where(and(eq(tasks.completedById, member.id), gte(tasks.completedAt, from), lt(tasks.completedAt, until)))
    .all()) {
    const day = dateOf(member, t.at!);
    active.add(day);
    finished.set(day, (finished.get(day) ?? 0) + (t.minutes ?? DEFAULT_ESTIMATE_MINUTES));
  }
  const byDow = new Map<number, number[]>();
  for (const day of active) {
    if (unusual.has(day)) continue;
    const dow = Temporal.PlainDate.from(day).dayOfWeek;
    const share = freeShare(busy.get(day)?.minutes ?? 0, usual.get(dow) ?? 0);
    const scale = Math.min(Math.max(share > 0 ? 1 / share : 2, 0.5), 2);
    let list = byDow.get(dow);
    if (!list) byDow.set(dow, (list = []));
    list.push((finished.get(day) ?? 0) * scale);
  }
  const learned = [1, 2, 3, 4, 5, 6, 7].map((dow) => {
    const samples = byDow.get(dow) ?? [];
    const base = defaultCapacity(dow, member);
    if (samples.length === 0) return { weekday: dow, minutes: base, samples: 0, confidence: 0 };
    const confidence = Math.min(samples.length / FULL_WEIGHT_SAMPLES, 1);
    const observed = Math.max(percentile(samples, 0.75), base * MIN_LEARNED_SHARE);
    const blended = (1 - confidence) * base + confidence * observed;
    const minutes = Math.min(Math.round(blended / 15) * 15, MAX_CAPACITY_MINUTES);
    return { weekday: dow, minutes, samples: samples.length, confidence: Math.round(confidence * 100) / 100 };
  });
  return { learned, usual };
}

/**
 * Capacity per weekday learned from what this member actually finished over recent weeks. A
 * day counts once they used Amble at all; its sample is the minutes they finished (estimates,
 * or 30 for unestimated tasks). A good day's worth, the 75th percentile, is the target, blended
 * with the default until there are enough samples to trust it.
 */
export function learnedCapacity(db: Db, member: Member, today = planningDate(member)): LearnedDay[] {
  return learnedWithUsual(db, member, today).learned;
}

/**
 * Task minutes that fit on a date for this member: the number they pinned for that weekday, else
 * what Amble learned, else the default.
 */
export function capacityFor(date: string, member?: Partial<Pick<Member, 'capacity' | 'startMinutes'>>, learned?: LearnedDay[]) {
  const dow = Temporal.PlainDate.from(date).dayOfWeek;
  const pinned = member?.capacity?.[String(dow)];
  if (pinned != null) return pinned;
  return learned?.find((d) => d.weekday === dow)?.minutes ?? defaultCapacity(dow, member);
}

/**
 * Room for tasks on a date once its calendar is counted against a usual day's, and how they said
 * the day was looking.
 */
export function roomAfterEvents(base: number, busyMinutes: number, usualMinutes: number, outlook?: DayRecord['outlook']) {
  if (base === 0) return 0;
  const room = Math.min(base * freeShare(busyMinutes, usualMinutes), base * MAX_ROOM_SHARE) * (outlook ? OUTLOOK_SHARE[outlook] : 1);
  return Math.round(room / 5) * 5;
}

export function loadLevel(minutes: number, capacity: number, fullAt: number = DAY_FILL.balanced.full): LoadLevel {
  return sharedLoadLevel(minutes, capacity, fullAt);
}

/**
 * How full each day is for one member: their planned tasks plus shared ones, against the room the
 * day has once their calendar is counted.
 */
export function getLoad(db: Db, me: Member, forMember: Member, start: string, end: string): DayLoad[] {
  if (end < start) throw new DomainError('The end date is before the start date.');
  if (daysBetween(start, end) >= MAX_RANGE_DAYS) throw new DomainError(`Ask for ${MAX_RANGE_DAYS} days or fewer at a time.`);
  const planned = listTasks(db, me, {
    plannedFrom: start,
    plannedTo: end,
    assignee: { memberId: forMember.id, includeShared: true },
  });
  const byDate = new Map<string, typeof planned>();
  for (const t of planned) {
    if (!t.plannedDate) continue;
    let list = byDate.get(t.plannedDate);
    if (!list) byDate.set(t.plannedDate, (list = []));
    list.push(t);
  }
  const { learned, usual } = learnedWithUsual(db, forMember, planningDate(forMember));
  const learnedByDow = new Map(learned.map((d) => [d.weekday, d.minutes]));
  const busy = busyByDay(db, forMember, start, end);
  // Everyone sees how a day they said was rough or lighter changes its room, never what they said.
  const said = outlooks(db, forMember.id, start, end);
  const fullAt = DAY_FILL[forMember.dayFill].full;
  return dateRange(start, end).map((date) => {
    const day = byDate.get(date) ?? [];
    let minutes = 0;
    let mustDo = 0;
    let guessed = 0;
    for (const t of day) {
      minutes += t.estimateMinutes ?? DEFAULT_ESTIMATE_MINUTES;
      if (t.mustDo) mustDo++;
      if (t.estimateMinutes == null) guessed++;
    }
    const dow = Temporal.PlainDate.from(date).dayOfWeek;
    const pinned = forMember.capacity?.[String(dow)];
    const base = pinned ?? learnedByDow.get(dow) ?? defaultCapacity(dow, forMember);
    const cal = busy.get(date) ?? { minutes: 0, events: 0 };
    const usualMinutes = usual.get(dow) ?? 0;
    const capacity = roomAfterEvents(base, cal.minutes, usualMinutes, said.get(date));
    return {
      date,
      weekday: weekday(date),
      tasks: day.length,
      mustDo,
      plannedMinutes: minutes,
      guessed,
      capacityMinutes: capacity,
      baseCapacityMinutes: base,
      eventMinutes: cal.minutes,
      events: cal.events,
      usualEventMinutes: usualMinutes,
      fullAt,
      level: loadLevel(minutes, capacity, fullAt),
    };
  });
}

/**
 * Picks the day between today and the due date with the most room left after adding the task.
 * Ties go to the earlier day, and a day that would go over capacity loses to any day that wouldn't.
 */
export function findGap(db: Db, me: Member, forMember: Member, dueDate: string, estimateMinutes?: number | null) {
  const today = planningDate(forMember);
  if (dueDate < today) throw new DomainError(`${dueDate} has already passed. Plan it for today (${today}) instead.`);
  const end = daysBetween(today, dueDate) >= MAX_RANGE_DAYS ? addDays(today, MAX_RANGE_DAYS - 1) : dueDate;
  const minutes = estimateMinutes ?? DEFAULT_ESTIMATE_MINUTES;
  const days = getLoad(db, me, forMember, today, end).map((d) => {
    const after = d.plannedMinutes + minutes;
    // Round to 5% so near-equal days count as a tie and the earlier one wins.
    const score = d.capacityMinutes ? Math.round((after / d.capacityMinutes) * 20) : Infinity;
    return { ...d, after, fits: after <= d.capacityMinutes, score };
  });
  const ranked = [...days].sort((a, b) => Number(b.fits) - Number(a.fits) || a.score - b.score || (a.date < b.date ? -1 : 1));
  const best = ranked[0]!;
  const room = best.capacityMinutes - best.plannedMinutes;
  const reason = best.fits
    ? `${best.weekday} ${best.date} has the most room before ${dueDate === end ? `it's due` : 'the end of the window'}: ${best.plannedMinutes} of ${best.capacityMinutes} minutes planned, so ${minutes} more still fits.`
    : `Every day through ${end} is already full. ${best.weekday} ${best.date} is the lightest, with ${Math.max(room, 0)} minutes free.`;
  return {
    date: best.date,
    weekday: best.weekday,
    fits: best.fits,
    reason,
    estimateMinutes: minutes,
    alternatives: ranked.slice(1, 3).map(({ date, weekday, plannedMinutes, capacityMinutes, fits }) => ({
      date,
      weekday,
      plannedMinutes,
      capacityMinutes,
      fits,
    })),
  };
}
