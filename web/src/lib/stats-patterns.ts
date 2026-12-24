// What the numbers on Stats are enough to say. A week in, there's no usual week yet, and one thing
// done on a Thursday isn't a habit.
import type { Stats } from './api.ts';

/** This many things done before the days and times they got done on mean anything. */
export const PATTERN_AFTER = 10;
/** Open tasks this new aren't piling up, they've only just been written down. */
const PILE_AFTER_DAYS = 7;
const MONTH_DAYS = 28;

/** About how many get done in a week, going by the full weeks since the first one, or null while that's fewer than two. */
export function usualWeek(weeks: Stats['weeks']): number | null {
  const full = weeks.slice(0, -1);
  const first = full.findIndex((w) => w.total > 0);
  const since = first < 0 ? [] : full.slice(first);
  if (since.length < 2) return null;
  return Math.round(since.reduce((n, w) => n + w.total, 0) / since.length) || null;
}

/** The one that stands out, or null when there's too little to go on or it's a tie. */
export function standsOut<T extends { count: number }>(counts: T[]): T | null {
  const [top, next] = [...counts].sort((a, b) => b.count - a.count);
  const total = counts.reduce((n, c) => n + c.count, 0);
  return top && total >= PATTERN_AFTER && top.count > (next?.count ?? 0) ? top : null;
}

/** Groups with something that's been waiting a while, each with how much more is open than a month ago (0 when it's newer than that). */
export function piles(groups: Stats['pilingUp']) {
  return groups.filter((g) => g.oldestDays >= PILE_AFTER_DAYS).map((g) => ({ ...g, net: g.oldestDays >= MONTH_DAYS ? g.added - g.done : 0 }));
}
