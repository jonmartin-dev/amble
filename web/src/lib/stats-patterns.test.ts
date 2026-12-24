import { describe, expect, it } from 'vitest';
import { piles, standsOut, usualWeek } from './stats-patterns.ts';

const weeks = (...totals: number[]) => totals.map((total, i) => ({ start: `2026-10-${String(i + 1).padStart(2, '0')}`, total, byMember: {} }));
const group = (oldestDays: number, added = 0, done = 0) => ({ groupId: 'g', name: 'Home', icon: 'home', color: 'teal', open: 3, oldestDays, added, done });

describe('a usual week', () => {
  it('waits for two full weeks', () => {
    expect(usualWeek(weeks(0, 0, 0, 1))).toBeNull();
    expect(usualWeek(weeks(0, 0, 5, 1))).toBeNull();
    expect(usualWeek(weeks(0, 4, 6, 1))).toBe(5);
  });

  it("counts from the first week something got done, and leaves out this one, which isn't over", () => {
    expect(usualWeek(weeks(0, 0, 0, 6, 0, 6, 100))).toBe(4);
  });

  it('never says about 0', () => {
    expect(usualWeek(weeks(1, 0, 0, 0, 0))).toBeNull();
    expect(usualWeek(weeks(0, 0, 0))).toBeNull();
  });
});

describe('what stands out', () => {
  it('needs enough to go on', () => {
    expect(standsOut([{ count: 1 }, { count: 0 }])).toBeNull();
    expect(standsOut([{ count: 9 }, { count: 0 }])).toBeNull();
    expect(standsOut([{ count: 4 }, { count: 6 }])).toEqual({ count: 6 });
  });

  it('is nothing on a tie, or with nothing at all', () => {
    expect(standsOut([{ count: 6 }, { count: 6 }])).toBeNull();
    expect(standsOut([])).toBeNull();
  });
});

describe('piling up', () => {
  it('leaves out what was only just written down', () => {
    expect(piles([group(0, 6), group(6, 6)])).toEqual([]);
  });

  it('compares with a month ago once there was one', () => {
    expect(piles([group(10, 6, 1)])[0]!.net).toBe(0);
    expect(piles([group(40, 6, 1)])[0]!.net).toBe(5);
    expect(piles([group(40, 1, 4)])[0]!.net).toBe(-3);
  });
});
