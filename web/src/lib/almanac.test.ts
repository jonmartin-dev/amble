import { describe, expect, it } from 'vitest';
import { dayLine } from './almanac.ts';
import { FACTS, TOPICS } from './facts/index.ts';

const day = (month: number, date: number, hour = 20) => new Date(2026, month - 1, date, hour);
const ordinary = { south: false, seen: [] as string[] };
const line = (now: Date, options = ordinary) => dayLine(now, FACTS, options);
const walk = new Set(FACTS.walk);

describe('the line under the view', () => {
  it('gives the day to the sky when the sky does something', () => {
    expect(line(new Date(2024, 11, 21, 12), { south: false, seen: ['fox'] })).toMatch(/shortest day/);
  });

  it('talks about whoever has turned up in the picture, on many of their days', () => {
    const fox = new Set(FACTS.about.find(([name]) => name === 'fox')![1]);
    const days = Array.from({ length: 120 }, (_, i) => line(new Date(2026, 5, 1 + i, 20), { ...ordinary, seen: ['owl', 'fox'] }));
    const about = days.filter((l) => fox.has(l));
    expect(about.length).toBeGreaterThan(12);
    expect(about.length).toBeLessThan(70);
    // All of the few things there are to say about a fox get said.
    expect(new Set(about).size).toBe(fox.size);
    // Something in the picture that there's nothing to say about gets no line.
    for (let i = 0; i < 60; i++) expect(line(new Date(2026, 5, 1 + i, 20), { ...ordinary, seen: ['laundry'] })).not.toMatch(/laundry/i);
  });

  it('says nothing about the lights that only holds at one end of the Earth', () => {
    const aurora = FACTS.about.find(([name]) => name === 'aurora')![1];
    for (const l of aurora) expect(l).not.toMatch(/northern|southern/i);
    const said = Array.from({ length: 200 }, (_, i) => line(new Date(2026, 0, 1 + i, 22), { south: true, seen: ['aurora'] }));
    expect(said.some((l) => aurora.includes(l))).toBe(true);
  });

  it('says the same thing all day, and something else most days', () => {
    expect(line(day(11, 29, 9))).toBe(line(day(11, 29, 22)));
    // After midnight still belongs to the day before, as the rest of the app has it.
    expect(line(new Date(2026, 10, 30, 1))).toBe(line(day(11, 29, 22)));
    const season = Array.from({ length: 90 }, (_, i) => line(new Date(2026, 5, 1 + i, 20)));
    expect(new Set(season).size).toBeGreaterThan(75);
    for (const l of season) expect(l).toMatch(/\.$/);
  });

  it('keeps a day’s line from morning to the small hours, whenever the moon turns', () => {
    let before = '';
    for (let i = 0; i < 400; i++) {
      const said = line(new Date(2026, 10, 30 + i, 5));
      expect(line(new Date(2026, 10, 30 + i, 12)), String(i)).toBe(said);
      expect(line(new Date(2026, 10, 30 + i, 21)), String(i)).toBe(said);
      // Past midnight is still the same day, until the morning.
      expect(line(new Date(2026, 10, 31 + i, 2)), String(i)).toBe(said);
      // And a turn of the moon is one day’s line, not the next morning’s too.
      expect(said, String(i)).not.toBe(before);
      before = said;
    }
  });

  it('walks through its lines with none coming round twice, for years', () => {
    const said: string[] = [];
    for (let i = 0; i < FACTS.walk.length; i++) {
      const l = line(new Date(2026, 10, 30 + i, 20));
      if (walk.has(l)) said.push(l);
    }
    // Most days get the next line of the walk, and in the years it lasts none is said twice.
    expect(said.length).toBeGreaterThan(FACTS.walk.length / 2);
    expect(new Set(said).size).toBe(said.length);
  });

  it('keeps to the time of year', () => {
    const lines = (month: number, south: boolean) => new Set(Array.from({ length: 28 }, (_, i) => line(day(month, 1 + i), { south, seen: [] })));
    const winter = new Set(FACTS.seasons.winter);
    const summer = new Set(FACTS.seasons.summer);
    expect([...lines(1, false)].some((l) => winter.has(l))).toBe(true);
    expect([...lines(1, false)].some((l) => summer.has(l))).toBe(false);
    expect([...lines(1, true)].some((l) => summer.has(l))).toBe(true);
    expect([...lines(1, true)].some((l) => winter.has(l))).toBe(false);
  });

  it('never says a line of the season twice in it, or again within the year', () => {
    const seasonal = new Set(Object.values(FACTS.seasons).flat());
    for (const south of [false, true]) {
      const last = new Map<string, number>();
      let said = 0;
      for (let i = 0; i < 365 * 12; i++) {
        const l = line(new Date(2026, 10, 30 + i, 20), { south, seen: [] });
        if (!seasonal.has(l)) continue;
        said++;
        if (last.has(l)) expect(i - last.get(l)!, l).toBeGreaterThan(365);
        last.set(l, i);
      }
      // Nine days of each season, less the ones the sky takes, and in time every line gets said.
      expect(said).toBeGreaterThan(12 * 4 * 6);
      expect(said).toBeLessThanOrEqual(12 * 4 * 9 + 9);
      expect(last.size).toBe(seasonal.size);
    }
  });
});

describe('the lines themselves', () => {
  const every = [...FACTS.about.flatMap(([, lines]) => lines), ...Object.values(FACTS.seasons).flat(), ...FACTS.walk];

  it('are each a short, calm sentence', () => {
    for (const l of every) {
      expect(l, l).toMatch(/^[A-Z0-9].*\.$/);
      // No shouting, no semicolons or dashes, and curly apostrophes throughout.
      expect(l, l).not.toMatch(/[!;—"']|\s\s/);
      expect(l.length, l).toBeLessThanOrEqual(84);
    }
  });

  it('never say the same thing twice', () => {
    const plain = (l: string) => l.toLowerCase().replace(/[^a-z0-9 ]/g, '');
    expect(new Set(every.map(plain)).size).toBe(every.length);
  });

  it('are enough to last', () => {
    expect(FACTS.walk.length).toBeGreaterThan(1300);
    expect(FACTS.walk.length).toBe(Object.values(TOPICS).flat().length);
    for (const [name, lines] of FACTS.about) expect(lines.length, name).toBeGreaterThanOrEqual(2);
    for (const lines of Object.values(FACTS.seasons)) expect(lines.length).toBeGreaterThanOrEqual(15);
  });

  it('come out in an order that mixes the subjects up', () => {
    const subject = new Map(Object.entries(TOPICS).flatMap(([name, lines]) => lines.map((l) => [l, name] as const)));
    // Never a week of lines on one subject.
    for (let i = 0; i + 7 <= FACTS.walk.length; i++) expect(new Set(FACTS.walk.slice(i, i + 7).map((l) => subject.get(l))).size, String(i)).toBeGreaterThan(1);
  });
});
