import { describe, expect, it } from 'vitest';
import { dayLabel, planningDate, isoDate, untilNextDay } from './dates.ts';

const TODAY = '2026-12-24';

describe('day labels', () => {
  it('names near days and dates later ones', () => {
    expect(dayLabel(TODAY, TODAY)).toBe('Today');
    expect(dayLabel('2026-12-25', TODAY)).toBe('Tomorrow');
    expect(dayLabel('2026-12-23', TODAY)).toBe('Yesterday');
    expect(dayLabel('2026-12-29', TODAY)).toBe('Tue');
    expect(dayLabel('2027-01-04', TODAY)).toBe('Jan 4');
  });

  it("says the year when it would be read as this one's", () => {
    expect(dayLabel('2027-12-05', TODAY)).toBe('Dec 5, 2027');
    expect(dayLabel('2025-12-05', TODAY)).toBe('Dec 5, 2025');
    expect(dayLabel('2026-12-05', TODAY)).toBe('Dec 5');
  });
});

describe('the day turning over', () => {
  const hours = (ms: number) => ms / 3_600_000;

  it('is at 4am, before and after midnight', () => {
    expect(hours(untilNextDay(new Date(2026, 11, 24, 22, 0)))).toBe(6);
    expect(hours(untilNextDay(new Date(2026, 11, 25, 1, 0)))).toBe(3);
    expect(hours(untilNextDay(new Date(2026, 11, 25, 4, 0)))).toBe(24);
  });

  it('lands in the next planning day', () => {
    for (const now of [new Date(2026, 11, 31, 23, 59), new Date(2027, 0, 1, 3, 59), new Date(2026, 1, 28, 12, 0)]) {
      const then = new Date(now.getTime() + untilNextDay(now) + 1);
      const next = planningDate(now);
      next.setDate(next.getDate() + 1);
      expect(isoDate(planningDate(then))).toBe(isoDate(next));
    }
  });
});
