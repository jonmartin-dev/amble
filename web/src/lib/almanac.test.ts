import { describe, expect, it } from 'vitest';
import { ABOUT, ANY, dayLine, SEASONS } from './almanac.ts';

const every = [...ABOUT.flatMap(([, lines]) => lines), ...Object.values(SEASONS).flat(), ...ANY];
const day = (month: number, date: number, hour = 20) => new Date(2026, month - 1, date, hour);
const ordinary = { south: false, seen: [] };

describe('the line under the view', () => {
  it('keeps every line short, calm and finished with a full stop', () => {
    for (const line of every) {
      expect(line, line).toMatch(/^[A-Z].*\.$/);
      expect(line, line).not.toMatch(/[!;—]/);
      expect(line.length, line).toBeLessThanOrEqual(84);
    }
    expect(new Set(every).size).toBe(every.length);
  });

  it('gives the day to the sky when the sky does something', () => {
    expect(dayLine(new Date(2024, 11, 21, 12), { south: false, seen: ['fox'] })).toMatch(/shortest day/);
  });

  it('talks about whoever has turned up in the picture', () => {
    expect(dayLine(day(11, 29), { ...ordinary, seen: ['fox'] })).toMatch(/fox/i);
    expect(dayLine(day(11, 29), { ...ordinary, seen: ['owl', 'fox'] })).toMatch(/fox/i);
    expect(dayLine(day(11, 29), { ...ordinary, seen: ['laundry', 'owl'] })).toMatch(/owl/i);
    expect(dayLine(day(2, 3), { south: true, seen: ['aurora'] })).toMatch(/southern lights/);
    expect(dayLine(day(2, 3), { south: false, seen: ['aurora'] })).toMatch(/northern lights/);
  });

  it('says the same thing all day, and something else most days', () => {
    expect(dayLine(day(11, 29, 9), ordinary)).toBe(dayLine(day(11, 29, 22), ordinary));
    // After midnight still belongs to the day before, as the rest of the app has it.
    expect(dayLine(new Date(2026, 10, 30, 1), ordinary)).toBe(dayLine(day(11, 29, 22), ordinary));
    const season = Array.from({ length: 90 }, (_, i) => dayLine(new Date(2026, 5, 1 + i, 20), ordinary));
    expect(new Set(season).size).toBeGreaterThan(50);
    for (const line of season) expect(line).toMatch(/\.$/);
  });

  it('keeps to the time of year', () => {
    const lines = (month: number, south: boolean) => new Set(Array.from({ length: 28 }, (_, i) => dayLine(day(month, 1 + i), { south, seen: [] })));
    const winter = new Set(SEASONS.winter);
    const summer = new Set(SEASONS.summer);
    expect([...lines(1, false)].some((l) => winter.has(l))).toBe(true);
    expect([...lines(1, false)].some((l) => summer.has(l))).toBe(false);
    expect([...lines(1, true)].some((l) => summer.has(l))).toBe(true);
    expect([...lines(1, true)].some((l) => winter.has(l))).toBe(false);
  });
});
