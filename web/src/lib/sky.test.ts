import { describe, expect, it } from 'vitest';
import { moonPhase, rng, shower, skyAt, skyEvent, skyTrend, southern, sunLongitude, yearTurn } from './sky.ts';

const utc = (iso: string) => new Date(`${iso}:00Z`);
/** How far apart two places on a circle are, the short way round. */
const apart = (a: number, b: number, round: number) => Math.abs(((a - b + round * 1.5) % round) - round / 2);

describe('the sun and moon', () => {
  it('puts the sun where the almanac has it at the turns of the year', () => {
    // Published instants of two equinoxes and two solstices.
    expect(apart(sunLongitude(utc('2024-03-20T03:06')), 0, 360)).toBeLessThan(0.05);
    expect(apart(sunLongitude(utc('2024-06-20T20:51')), 90, 360)).toBeLessThan(0.05);
    expect(apart(sunLongitude(utc('2025-09-22T18:19')), 180, 360)).toBeLessThan(0.05);
    expect(apart(sunLongitude(utc('2025-12-21T15:03')), 270, 360)).toBeLessThan(0.05);
  });

  it('has the moon new at a solar eclipse and full at a lunar one', () => {
    expect(apart(moonPhase(utc('2024-04-08T18:21')), 0, 1)).toBeLessThan(0.005);
    expect(apart(moonPhase(utc('2017-08-21T18:30')), 0, 1)).toBeLessThan(0.005);
    expect(apart(moonPhase(utc('2025-03-14T06:55')), 0.5, 1)).toBeLessThan(0.005);
    expect(apart(moonPhase(utc('2025-09-07T18:09')), 0.5, 1)).toBeLessThan(0.005);
  });

  it('knows which time zones are south of the equator', () => {
    for (const zone of ['Australia/Sydney', 'Pacific/Auckland', 'America/Sao_Paulo', 'America/Argentina/Buenos_Aires', 'Africa/Johannesburg']) expect(southern(zone)).toBe(true);
    for (const zone of ['America/Chicago', 'Europe/London', 'Asia/Tokyo', 'Pacific/Honolulu', 'Africa/Cairo', 'UTC']) expect(southern(zone)).toBe(false);
  });

  it('runs the year the other way round in the south', () => {
    const midsummer = new Date(2026, 5, 21, 12);
    expect(yearTurn(midsummer, false)).toBeCloseTo(0.25, 2);
    expect(yearTurn(midsummer, true)).toBeCloseTo(0.75, 2);
  });
});

describe('the sky at a moment', () => {
  it('has daylight at one in the afternoon and night at one in the morning, all year', () => {
    for (let month = 0; month < 12; month++) {
      for (const south of [false, true]) {
        const day = skyAt(new Date(2026, month, 15, 13), south);
        const night = skyAt(new Date(2026, month, 15, 1), south);
        expect(day.sun.up).toBe(true);
        expect(day.dark).toBe(0);
        expect(day.sun.height).toBeGreaterThan(0.3);
        expect(night.sun.up).toBe(false);
        expect(night.dark).toBe(1);
        expect(night.glow).toBe(0);
      }
    }
  });

  it('gives summer longer days and a higher sun than winter', () => {
    const summer = skyAt(new Date(2026, 5, 21, 13), false);
    const winter = skyAt(new Date(2026, 11, 21, 13), false);
    expect(summer.daylight).toBeGreaterThan(winter.daylight + 4);
    expect(summer.sun.height).toBeGreaterThan(winter.sun.height + 0.4);
    // And the same June day is the short one in the south.
    expect(skyAt(new Date(2026, 5, 21, 13), true).daylight).toBeCloseTo(winter.daylight, 0);
  });

  it('warms and then darkens through the evening', () => {
    const noon = new Date(2026, 8, 22, 12);
    const { clock, daylight } = skyAt(noon, false);
    /** The sky some minutes after sunset (before it, when negative). */
    const after = (minutes: number) => skyAt(new Date(noon.getTime() + ((daylight - clock) * 60 + minutes) * 60_000), false);
    expect(after(-180).glow).toBe(0);
    expect(after(-20).glow).toBeGreaterThan(0.6);
    expect(after(-20).dark).toBe(0);
    expect(after(20).dark).toBeGreaterThan(0.3);
    expect(after(20).dark).toBeLessThan(0.6);
    expect(after(60).dark).toBe(1);
  });

  it('has a full moon up at midnight and a new one down', () => {
    const full = skyAt(new Date(2025, 8, 8, 0, 30), false);
    expect(full.moon.up).toBe(true);
    expect(full.moon.lit).toBeGreaterThan(0.95);
    const none = skyAt(new Date(2024, 3, 9, 0, 30), false);
    expect(none.moon.up).toBe(false);
    expect(none.moon.lit).toBeLessThan(0.05);
  });
});

describe('what the sky is doing today', () => {
  it('marks the shortest and longest days by hemisphere', () => {
    const solstice = new Date(2024, 11, 21, 12);
    expect(skyEvent(solstice, false)).toMatch(/shortest day/);
    expect(skyEvent(solstice, true)).toMatch(/longest day/);
    expect(skyEvent(new Date(2025, 2, 20, 12), false)).toBe('Day and night are the same length today.');
  });

  it('knows the nights the meteor showers are at their best', () => {
    expect(shower(new Date(2025, 7, 12, 21))).toBe('Perseid');
    expect(skyEvent(new Date(2025, 7, 12, 21), false)).toBe('The Perseid meteors are at their best around tonight.');
    expect(shower(new Date(2025, 7, 20, 21))).toBeNull();
  });

  it('gives a full moon its old name in the north, with the Harvest Moon nearest the equinox', () => {
    expect(skyEvent(utc('2025-09-07T18:09'), false)).toBe('Tonight’s full moon is the Corn Moon.');
    expect(skyEvent(utc('2025-10-07T03:48'), false)).toBe('Tonight’s full moon is the Harvest Moon.');
    expect(skyEvent(utc('2025-10-07T03:48'), true)).toMatch(/full moon tonight|moon is full tonight/);
  });

  it('puts the moon’s turns a different way from one month to the next', () => {
    const said = new Set<string>();
    // A year of new moons, a month apart from one in September 2025.
    for (let i = 0; i < 12; i++) {
      const at = new Date(utc('2025-09-21T19:54').getTime() + i * 29.530588853 * 86_400_000);
      const line = skyEvent(at, true);
      // A night the meteors are at their best goes to them.
      if (line && /moon/.test(line)) said.add(line);
    }
    expect(said.size).toBe(3);
  });

  it('gives each turn of the moon to one evening and no other', () => {
    let fulls = 0;
    let before: string | null = null;
    // Three years of evenings have 37 full moons, less any on a night the meteors or the year's turn take.
    for (let i = 0; i < 1095; i++) {
      const line = skyEvent(new Date(2026, 0, 1 + i, 21), false);
      if (line && /full moon/.test(line)) fulls++;
      if (line) expect(line, String(i)).not.toBe(before);
      before = line;
    }
    expect(fulls).toBeGreaterThanOrEqual(35);
    expect(fulls).toBeLessThanOrEqual(37);
  });

  it('says nothing special on an ordinary day', () => {
    expect(skyEvent(new Date(2026, 10, 29, 20), false)).toBeNull();
  });

  it('has the moon and the length of the days to fall back on', () => {
    const lines = skyTrend(new Date(2026, 10, 29, 20), false);
    expect(lines[0]).toMatch(/waning tonight|shrinking, night by night|a little less moon/);
    expect(lines[1]).toMatch(/^New moon in \d+ days\.$/);
    expect(lines[2]).toBe('3 weeks to the shortest day.');
    expect(skyTrend(new Date(2026, 10, 29, 20), true)[2]).toBe('3 weeks to the longest day.');
    expect(skyTrend(new Date(2024, 11, 20, 12), false)).toContain('Tomorrow is the shortest day.');
    expect(skyTrend(new Date(2026, 1, 12, 12), false)).toContain('The days are getting longer.');
    // In high summer the days are shortening and the shortest is months off, so only the moon's left.
    expect(skyTrend(new Date(2026, 7, 12, 12), false)).toHaveLength(2);
  });
});

describe('rng', () => {
  it('gives the same run for the same seed, and another for another', () => {
    const a = rng('2026-11-29 clouds');
    const b = rng('2026-11-29 clouds');
    const c = rng('2026-11-30 clouds');
    const run = (r: () => number) => Array.from({ length: 5 }, r);
    const first = run(a);
    expect(run(b)).toEqual(first);
    expect(run(c)).not.toEqual(first);
    expect(first.every((n) => n >= 0 && n < 1)).toBe(true);
  });
});
