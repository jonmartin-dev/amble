// Reads what someone types into quick add for the parts Amble has fields for, with no AI: a day,
// a deadline, a time of day, a reminder, must-do, a repeat, a #group and an @person. Each part
// keeps where it was in the text, so the app takes out only the words of the parts it uses: a
// part the person overrides with a chip stays in the title as typed. Conservative on purpose: a
// word it isn't sure of ("sat", "urgent care", "weekly planner", "tomorrow's lunch") is left alone.
// Missing a day costs a tap, and a title with a word gone is wrong. English for now. Dates are YYYY-MM-DD.
import type { Repeat } from './repeat.ts';

export type QuickTime = 'morning' | 'afternoon' | 'evening';
export type QuickField = 'plannedDate' | 'dueDate' | 'timeOfDay' | 'remindAt' | 'mustDo' | 'repeat' | 'group' | 'person';

export interface QuickParse {
  plannedDate?: string;
  dueDate?: string;
  timeOfDay?: QuickTime;
  /** A local date and minutes after midnight. */
  remindAt?: { date: string; minutes: number };
  mustDo?: true;
  repeat?: Repeat;
  /** The word after #, for the app to match against its groups. */
  group?: string;
  /** The word after @, for the app to match against the household. */
  person?: string;
  /** Where each part was in the text, as [start, end) ranges. */
  spans: Partial<Record<QuickField, [number, number][]>>;
}

const DAY_MS = 86_400_000;
const toDate = (iso: string) => new Date(`${iso}T00:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);
export const addDaysIso = (date: string, n: number) => iso(new Date(toDate(date).getTime() + n * DAY_MS));
/** Whether it's a day that exists (no November 31st). */
const real = (date: string) => {
  const t = toDate(date);
  return !Number.isNaN(t.getTime()) && iso(t) === date;
};
/** ISO weekday, 1 (Monday) to 7 (Sunday). */
const weekdayOf = (date: string) => ((toDate(date).getUTCDay() + 6) % 7) + 1;

const WEEKDAYS: [RegExp, number][] = [
  [/^mon(day)?$/, 1],
  [/^tue(s|sday)?$/, 2],
  [/^wed(s|nesday)?$/, 3],
  [/^thu(r|rs|rsday)?$/, 4],
  [/^fri(day)?$/, 5],
  // "sat" and "sun" are words too, so only the whole names.
  [/^saturday$/, 6],
  [/^sunday$/, 7],
];
const DAY_WORD = 'mon(?:day)?|tues?(?:day)?|weds?(?:nesday)?|thu(?:rs?(?:day)?)?|fri(?:day)?|saturday|sunday';
const weekdayNumber = (word: string) => WEEKDAYS.find(([re]) => re.test(word.toLowerCase()))?.[1];

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_WORD = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const monthNumber = (word: string) => MONTHS.indexOf(word.slice(0, 3).toLowerCase()) + 1;

const NUMBER_WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, couple: 2, few: 3 };
const amount = (word: string) => NUMBER_WORDS[word.toLowerCase()] ?? Number(word);

/** The next `weekday` from today, today included; with `next`, that weekday in the week after this one. */
function onWeekday(today: string, weekday: number, next: boolean) {
  const now = weekdayOf(today);
  if (!next) return addDaysIso(today, (weekday - now + 7) % 7);
  return addDaysIso(today, 7 - now + weekday);
}

/** A month and day this year, or next year once it's gone by. */
function onMonthDay(today: string, month: number, day: number) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const year = Number(today.slice(0, 4));
  for (const y of [year, year + 1]) {
    const d = `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (!real(d)) return undefined; // February 30th and the like.
    if (d >= today) return d;
  }
  return undefined;
}

/** A full date with its year ("12/5/26"), unless it's gone by. */
function onFullDate(today: string, month: number, day: number, year: number) {
  const d = `${year < 100 ? 2000 + year : year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return real(d) && d >= today ? d : undefined;
}

// What can come after a day, a deadline or "weekly" that's about the task and not part of what it's
// called: nothing, punctuation, or when and how it's to be done.
const ENDS = /^\s*(?:$|[,.;:!?()]|[-\u2013\u2014] |[#@]|(?:at|in|by|before|after|until|starting|on|from|every|and|then|remind|morning|afternoon|evening|night|noon|tonight|today|tomorrow|must[- ]do|asap|urgent)\b|\d{1,2}(?::\d{2})?\s*(?:am|pm)\b)/i;

// Days that are part of a name.
const NAMED = /\b(?:sunday school|(?:black|good) friday|cyber monday|giving tuesday|(?:shrove|fat) tuesday|ash wednesday|maundy thursday|holy saturday|(?:palm|easter|super bowl) sunday)\b/gi;

interface Found {
  date: string;
  start: number;
  end: number;
  evening?: boolean;
  /** Said as a day of the week, so once it's gone by it's next week's. */
  weekday?: boolean;
}

/** Every day the text names, with where. */
function findDates(text: string, today: string): Found[] {
  const found: Found[] = [];
  const named = [...text.matchAll(NAMED)].map((m) => [m.index, m.index + m[0].length] as const);
  const add = (m: RegExpExecArray, date: string | undefined, extra: Partial<Found> = {}) => {
    const start = m.index;
    const end = start + m[0].length;
    // "tomorrow's lunch" and "Friday-night dinner" are what it's called.
    if (!date || /^(?:['\u2019]\w|-\w)/.test(text.slice(end)) || named.some(([s, e]) => start < e && end > s)) return;
    found.push({ date, start, end, ...extra });
  };
  const ends = (m: RegExpExecArray) => ENDS.test(text.slice(m.index + m[0].length));
  const each = (re: RegExp, fn: (m: RegExpExecArray) => void) => {
    for (const m of text.matchAll(re)) fn(m as RegExpExecArray);
  };
  each(/\b(?:for )?today\b/gi, (m) => add(m, today));
  each(/\btonight\b/gi, (m) => add(m, today, { evening: true }));
  each(/\b(?:on |for )?(?:the )?day after tomorrow\b/gi, (m) => add(m, addDaysIso(today, 2)));
  each(/\b(?:for )?(?:tomorrow|tmrw|tmr)( night)?\b/gi, (m) => add(m, addDaysIso(today, 1), { evening: Boolean(m[1]) }));
  // On a Sunday it's still this weekend.
  const weekend = weekdayOf(today) === 7 ? today : onWeekday(today, 6, false);
  each(/\b(?:this|(?:on|over|for) (?:the|this)) weekend\b/gi, (m) => add(m, weekend));
  each(/\bweekend\b/gi, (m) => ends(m) && add(m, weekend));
  each(/\bnext weekend\b/gi, (m) => add(m, onWeekday(today, 6, true)));
  each(/\bnext week\b/gi, (m) => add(m, onWeekday(today, 1, true)));
  each(new RegExp(`\\b(?:on )?(?:(this|next) )?(${DAY_WORD})( night)?\\b`, 'gi'), (m) => {
    const day = weekdayNumber(m[2]!);
    if (day) add(m, onWeekday(today, day, m[1]?.toLowerCase() === 'next'), { evening: Boolean(m[3]), weekday: true });
  });
  each(/\bin (\d{1,2}|an?|one|two|three|four|five|six|seven|eight|nine|ten|a couple of|a few) (days?|weeks?)\b/gi, (m) => {
    const n = amount(m[1]!.replace(/^a (couple|few) of$/i, '$1'));
    if (Number.isFinite(n) && n > 0) add(m, addDaysIso(today, n * (m[2]!.toLowerCase().startsWith('week') ? 7 : 1)));
  });
  each(new RegExp(`\\b(?:on )?(${MONTH_WORD})\\.? (\\d{1,2})(?:st|nd|rd|th)?\\b`, 'gi'), (m) => add(m, onMonthDay(today, monthNumber(m[1]!), Number(m[2]))));
  each(new RegExp(`\\b(?:on )?(?:the )?(\\d{1,2})(?:st|nd|rd|th)?(?: of)? (${MONTH_WORD})\\b`, 'gi'), (m) => add(m, onMonthDay(today, monthNumber(m[2]!), Number(m[1]))));
  each(/(?<![\d/])(?:\bon )?(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b(?!\/)/g, (m) => add(m, onFullDate(today, Number(m[1]), Number(m[2]), Number(m[3]))));
  each(/(?<![\d/])(\bon )?(\d{1,2})\/(\d{1,2})\b(?!\/)/g, (m) => {
    // "1/2 gallon of milk" and "2 1/4 cups" are amounts: a half, third, quarter or eighth of something.
    const fraction = Number(m[2]) < Number(m[3]) && /^[2348]$/.test(m[3]!);
    if (fraction && !m[1] && (/\d\s+$/.test(text.slice(0, m.index)) || !ends(m))) return;
    add(m, onMonthDay(today, Number(m[2]), Number(m[3])));
  });
  each(/\b(on )?the (\d{1,2})(?:st|nd|rd|th)\b(?! of)/gi, (m) => {
    // "the 2nd bathroom" isn't a day, unless it was "on", "by" or "due" the 2nd.
    if (!m[1] && !ends(m) && !/\b(?:by|due|before|until)\s+$/i.test(text.slice(0, m.index))) return;
    // This month's, or next month's once it's gone by.
    const day = String(Number(m[2])).padStart(2, '0');
    const year = Number(today.slice(0, 4));
    const month = Number(today.slice(5, 7));
    const here = `${today.slice(0, 7)}-${day}`;
    const next = month === 12 ? `${year + 1}-01-${day}` : `${year}-${String(month + 1).padStart(2, '0')}-${day}`;
    add(m, [here, next].find((d) => real(d) && d >= today));
  });
  // Overlaps ("on Oct 20" inside a longer match): keep the longest.
  found.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  return found.filter((f, i) => !found.some((g, j) => j !== i && g.start <= f.start && g.end >= f.end && g.end - g.start > f.end - f.start));
}

interface FoundTime {
  minutes: number;
  start: number;
  end: number;
  /** Said without am or pm, so naming the part of the day settles which. */
  loose?: boolean;
}

// What happens in the evening, so "dinner at 7" isn't breakfast.
const EVENING_THINGS = /\b(?:dinner|supper|movie|concert|drinks|bedtime)\b/i;

/**
 * Clock times: "at 3", "3pm", "at 15:30", "noon". Without am or pm, 1 to 6 is afternoon and 7 to 11
 * morning, or evening for something like dinner.
 */
function findTimes(text: string): FoundTime[] {
  const found: FoundTime[] = [];
  const late = EVENING_THINGS.test(text);
  for (const m of text.matchAll(/\b(?:at |@ ?)?(noon|midday|midnight)\b/gi)) {
    const midnight = m[1]!.toLowerCase() === 'midnight';
    found.push({ minutes: midnight ? 0 : 12 * 60, start: m.index!, end: m.index! + m[0].length, loose: midnight });
  }
  for (const m of text.matchAll(/\b(at )?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?=\W|$)/gi)) {
    const [, at, h, mm, ap] = m;
    // A bare number is only a time after "at", or with am/pm.
    if (!at && !ap && !mm) continue;
    let hour = Number(h);
    const minute = mm ? Number(mm) : 0;
    if (hour > 23 || minute > 59) continue;
    const pm = ap?.toLowerCase().startsWith('p');
    const explicit24h = Boolean(mm && h!.length === 2 && h!.startsWith('0'));
    const loose = !ap && !explicit24h && hour >= 1 && hour <= 12;
    if (ap) hour = (hour % 12) + (pm ? 12 : 0);
    else if (loose && (hour <= 6 || (late && hour < 12))) hour += 12;
    found.push({ minutes: hour * 60 + minute, start: m.index!, end: m.index! + m[0].length, loose });
  }
  return found;
}

const bucket = (minutes: number): QuickTime => (minutes < 12 * 60 ? 'morning' : minutes < 17 * 60 ? 'afternoon' : 'evening');

/** When a reminder goes out if only the part of the day was said; a day alone is the morning. */
const PART_MINUTES: Record<QuickTime, number> = { morning: 9 * 60, afternoon: 14 * 60, evening: 18 * 60 };

/** A clock time in the part of the day said with it: "tonight at 8" is 8pm. 12 tonight is the end of the day, 24:00. */
function timeIn(part: QuickTime | undefined, t: FoundTime) {
  if (!part || !t.loose) return t.minutes;
  const clock = t.minutes % (12 * 60);
  if (part === 'morning') return clock;
  return clock + (part === 'evening' && clock < 60 ? 24 : 12) * 60;
}

const isoOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const minutesOf = (d: Date) => d.getHours() * 60 + d.getMinutes();
/** A local date and minutes after midnight, as a moment. */
function momentOf({ date, minutes }: { date: string; minutes: number }) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y!, m! - 1, d!, Math.floor(minutes / 60), minutes % 60);
}

/** `today` is the person's planning day (it turns over at 4am); `now` the clock, for reminders. */
export function parseQuick(text: string, today: string, now = new Date()): QuickParse {
  const out: QuickParse = { spans: {} };
  const span = (field: QuickField, start: number, end: number) => (out.spans[field] ??= []).push([start, end]);

  // Must do. "Urgent" says so first or last, and elsewhere it's a word like any other (urgent care).
  for (const m of text.matchAll(/\b(must[- ]do|urgent|asap)\b|!+(?=\s*$)/gi)) {
    const after = text.slice(m.index + m[0].length);
    if (/^urgent$/i.test(m[0]) && !/^\s*(?:$|[:,!]|[-\u2013\u2014] )/.test(after)) continue;
    out.mustDo = true;
    span('mustDo', m.index!, m.index! + m[0].length);
  }
  // A #group and an @person.
  const tag = /(?:^|\s)#([\p{L}\p{N}][\p{L}\p{N}_-]*)/u.exec(text);
  if (tag) {
    out.group = tag[1];
    span('group', tag.index + tag[0].indexOf('#'), tag.index + tag[0].length);
  }
  const at = /(?:^|\s)@([\p{L}][\p{L}\p{N}_-]*)/u.exec(text);
  if (at) {
    out.person = at[1];
    span('person', at.index + at[0].indexOf('@'), at.index + at[0].length);
  }

  // Repeats. Whatever a repeat names isn't also a day.
  let repeatSpan: [number, number] | null = null;
  const every = [...text.matchAll(new RegExp(
    `\\b(?:every (other )?(day|week|month|year|weekday|weekend|(?:(?:${DAY_WORD})s?(?:,? (?:and )?)?)+)|(daily|weekly|monthly|yearly|annually))\\b`,
    'gi',
  ))].find(
    // "weekly" and the like are a repeat last, or before a time ("vitamins daily at 8"), and not in
    // "a weekly planner" or "the daily news".
    (m) => !m[3] || (ENDS.test(text.slice(m.index + m[0].length)) && !/\b(?:an?|the|my|our|your|his|her|their|this|bi|semi)[\s-]+$/i.test(text.slice(0, m.index))),
  );
  if (every) {
    const [, other, what, adverb] = every;
    const n = other ? 2 : 1;
    const word = (adverb ?? what ?? '').toLowerCase();
    let repeat: Repeat | undefined;
    if (word === 'day' || word === 'daily') repeat = { mode: 'schedule', every: n, unit: 'day' };
    else if (word === 'week' || word === 'weekly') repeat = { mode: 'schedule', every: n, unit: 'week' };
    else if (word === 'month' || word === 'monthly') repeat = { mode: 'schedule', every: n, unit: 'month' };
    else if (word === 'year' || word === 'yearly' || word === 'annually') repeat = { mode: 'schedule', every: n, unit: 'year' };
    else if (word === 'weekday') repeat = { mode: 'schedule', every: 1, unit: 'week', weekdays: [1, 2, 3, 4, 5] };
    else if (word === 'weekend') repeat = { mode: 'schedule', every: 1, unit: 'week', weekdays: [6, 7] };
    else {
      const days = [...word.matchAll(new RegExp(`(${DAY_WORD})s?`, 'gi'))].map((d) => weekdayNumber(d[1]!)).filter((d): d is number => !!d);
      if (days.length) repeat = { mode: 'schedule', every: n, unit: 'week', weekdays: [...new Set(days)].sort() };
    }
    if (repeat) {
      out.repeat = repeat;
      repeatSpan = [every.index, every.index + every[0].replace(/[,\s]+(?:and)?\s*$/i, '').length];
      span('repeat', ...repeatSpan);
      // A weekly repeat starts on its first day.
      if (repeat.weekdays?.length && !out.plannedDate) out.plannedDate = onWeekday(today, repeat.weekdays.find((d) => d >= weekdayOf(today)) ?? repeat.weekdays[0]!, false);
    }
  }

  // Where the reminder is said: "remind me to X at 5" (all of it is the reminder, and the task goes
  // on that day), or "X Friday, remind me Thursday at 6" (only what follows is).
  const remind = /(?:,\s*)?\bremind me\b(?: to\b)?/i.exec(text);
  const leading = remind != null && text.slice(0, remind.index).trim() === '';
  const inReminder = (start: number) => remind != null && (leading || start >= remind.index);
  const inTask = (start: number) => !remind || leading || start < remind.index;

  const outside = (s: number, e: number) => !repeatSpan || e <= repeatSpan[0] || s >= repeatSpan[1];
  const dates = findDates(text, today).filter((d) => outside(d.start, d.end));
  const times = findTimes(text).filter((t) => outside(t.start, t.end));

  // Deadlines: "by Friday", "due Friday", "before the 20th".
  for (const d of dates) {
    const lead = /\b(by|due|before)\s+$/i.exec(text.slice(Math.max(0, d.start - 8), d.start));
    if (lead && inTask(d.start) && !out.dueDate) {
      out.dueDate = d.date;
      span('dueDate', d.start - lead[0].length, d.end);
    }
  }
  const free = dates.filter((d) => !(out.spans.dueDate ?? []).some(([s, e]) => d.start >= s && d.end <= e));

  // "in the morning", "Friday morning" and a last "morning" say when, and come out of the title. A
  // first one ("morning run") says when and is what it's called too. Anywhere else it's only a word.
  const parts = [...text.matchAll(/\b(in the |this )?(morning|afternoon|evening)\b/gi)].flatMap((m) => {
    const start = m.index;
    const end = start + m[0].length;
    const when = Boolean(m[1]) || dates.some((d) => d.end <= start && text.slice(d.end, start).trim() === '') || /^\s*(?:$|[,.;:!?()]|(?:at|remind)\b|\d)/i.test(text.slice(end));
    const first = text.slice(0, start).trim() === '';
    return when || first ? [{ part: m[2]!.toLowerCase() as QuickTime, start, end, when }] : [];
  });

  // The reminder: the day, part of the day and time said with it, or how long from now.
  let remindOn: { weekday: boolean; part?: QuickTime; clock: boolean } | null = null;
  if (remind) {
    span('remindAt', remind.index, remind.index + remind[0].length);
    const wait = [...text.matchAll(/\bin (?:about )?(\d{1,3}|an?|half an|one|two|three|four|five|six|seven|eight|nine|ten|a couple of|a few) (min(?:ute)?s?|h(?:ou)?rs?)\b/gi)].find((m) => inReminder(m.index));
    const day = free.find((d) => inReminder(d.start));
    const time = times.find((t) => inReminder(t.start));
    const said = parts.find((p) => inReminder(p.start));
    const part = said?.part ?? (day?.evening ? 'evening' : undefined);
    if (wait) {
      span('remindAt', wait.index, wait.index + wait[0].length);
      const n = /^half/i.test(wait[1]!) ? 0.5 : amount(wait[1]!.replace(/^a (couple|few) of$|^a (few)$/i, '$1$2'));
      const at = new Date(now.getTime() + n * (/^h/i.test(wait[2]!) ? 60 : 1) * 60_000);
      out.remindAt = { date: isoOf(at), minutes: minutesOf(at) };
      // Before 4am still belongs to the evening before.
      const on = isoOf(new Date(at.getTime() - 4 * 60 * 60_000));
      if (leading) out.plannedDate = on > today ? on : today;
    } else if (day || time || said) {
      if (day) span('remindAt', day.start, day.end);
      if (time) span('remindAt', time.start, time.end);
      if (said && !leading) span('remindAt', said.start, said.end);
      remindOn = { weekday: Boolean(day?.weekday), part, clock: time != null };
      out.remindAt = { date: day?.date ?? '', minutes: time ? timeIn(part, time) : PART_MINUTES[part ?? 'morning'] };
      if (leading && day) out.plannedDate = day.date;
      if (leading && part) out.timeOfDay = part;
    }
  }

  // The day it goes on: the first other day named.
  const planned = leading ? undefined : free.find((d) => inTask(d.start));
  if (planned) {
    out.plannedDate = planned.date;
    span('plannedDate', planned.start, planned.end);
    if (planned.evening) out.timeOfDay = 'evening';
  }
  if (out.remindAt && remindOn) {
    const { weekday, part, clock } = remindOn;
    const at = out.remindAt;
    // Only the evening was said, or only today, and there's still some of it left.
    const stillOn = !clock && (part === 'evening' || (part ?? bucket(minutesOf(now))) === bucket(minutesOf(now)));
    // A time alone: on the task's day, or today if that's still to come, else tomorrow.
    if (!at.date) at.date = out.plannedDate ?? (at.minutes > minutesOf(now) || (stillOn && part) ? today : addDaysIso(today, 1));
    const day = at.date;
    if (at.minutes >= 24 * 60) Object.assign(at, { date: addDaysIso(day, 1), minutes: at.minutes - 24 * 60 });
    // A reminder can't be in the past.
    if (momentOf(at) <= now) {
      if (day === today && stillOn) {
        // The usual time for it has gone by, so in an hour or so.
        const half = 30 * 60_000;
        const soon = new Date(Math.ceil((now.getTime() + 2 * half) / half) * half);
        Object.assign(at, { date: isoOf(soon), minutes: minutesOf(soon) });
      } else {
        // A day of the week is next week's. Otherwise it's the next time the clock says that, which
        // after midnight can still be on today's date.
        if (weekday) at.date = addDaysIso(at.date, 7);
        else {
          at.date = at.date < isoOf(now) ? isoOf(now) : addDaysIso(at.date, 1);
          if (momentOf(at) <= now) at.date = addDaysIso(at.date, 1);
        }
        if (out.plannedDate === day) out.plannedDate = at.date;
      }
    }
  }
  if (out.remindAt && !out.plannedDate) out.plannedDate = out.remindAt.date;

  // The time of day: a word for it, or a clock time (which stays in the title, since tasks have no
  // exact times), or the reminder's, when it's on the task's own day.
  const part = parts[0];
  if (part && inTask(part.start)) {
    out.timeOfDay = part.part;
    if (part.when) span('timeOfDay', part.start, part.end);
  } else if (!out.timeOfDay) {
    const time = leading ? undefined : times.find((t) => inTask(t.start));
    if (time) out.timeOfDay = bucket(time.minutes);
    else if (out.remindAt && out.remindAt.date === out.plannedDate) out.timeOfDay = bucket(out.remindAt.minutes);
  }
  return out;
}

/** The title once the words of the parts in `used` are taken out, and loose joining words tidied away. */
export function quickTitle(text: string, parse: QuickParse, used: Iterable<QuickField>): string {
  const cuts = [...used].flatMap((f) => parse.spans[f] ?? []).sort((a, b) => a[0] - b[0]);
  let title = '';
  let at = 0;
  for (const [s, e] of cuts) {
    if (s < at) {
      at = Math.max(at, e);
      continue;
    }
    title += `${text.slice(at, s)} `;
    at = e;
  }
  title += text.slice(at);
  title = title
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,;:-]+|[\s,;:-]+$/g, '');
  // Only a word left hanging by what was taken out: "log in" and "to do list" stay whole.
  if (cuts.length && !text.slice(0, cuts[0]![0]).trim()) title = title.replace(/^(?:and|to)\s+/i, '');
  if (cuts.length && !/[\p{L}\p{N}]/u.test(text.slice(at))) title = title.replace(/(?:^|\s)(?:over the|the|at|by|for|and)$/i, '');
  return title.replace(/[\s,;:-]+$/g, '').trim();
}
