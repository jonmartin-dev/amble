import { describe, expect, it } from 'vitest';
import { view, type View } from './scene.ts';

const at = (month: number, date: number, hour: number) => new Date(2026, month - 1, date, Math.floor(hour), Math.round((hour % 1) * 60));
const whole = (made: View) => made.sky + made.land + made.bits.map((b) => b.body + Object.values(b.vars ?? {}).join(' ')).join('');
const count = (text: string, piece: string) => text.split(piece).length - 1;

describe('the view', () => {
  it('draws the same picture for the same moment', () => {
    expect(view(at(11, 29, 20))).toEqual(view(at(11, 29, 20)));
    expect(whole(view(at(11, 29, 20)))).not.toBe(whole(view(at(11, 29, 12))));
  });

  it('is sound markup at any hour of any season, north and south', () => {
    for (let day = 0; day < 365; day += 9) {
      for (let hour = 0; hour < 24; hour += 2.5) {
        for (const south of [false, true]) {
          const made = view(new Date(2026, 0, 1 + day, Math.floor(hour), (hour % 1) * 60), { south });
          const text = whole(made);
          expect(/NaN|undefined|Infinity|null/.exec(text)?.[0]).toBeUndefined();
          for (const part of [made.sky, made.land]) {
            for (const tag of ['g', 'defs', 'clipPath', 'linearGradient', 'radialGradient']) expect(count(part, `<${tag}`), tag).toBe(count(part, `</${tag}>`));
          }
          expect(new Set(made.bits.map((b) => b.id)).size).toBe(made.bits.length);
          for (const bit of made.bits) expect(bit.box.every(Number.isFinite)).toBe(true);
        }
      }
    }
  });

  it('has stars at night and none by day', () => {
    const stars = (made: View) => made.bits.filter((b) => b.move === 'twinkle' && /^(stars|twinkle)/.test(b.id));
    expect(stars(view(at(11, 29, 21))).length).toBeGreaterThan(15);
    expect(stars(view(at(11, 29, 12)))).toHaveLength(0);
  });

  it('gives the wind something to move by day and the light something to do at night', () => {
    const moves = (made: View) => new Set(made.bits.map((b) => b.move));
    const day = view(at(6, 10, 14), { force: ['clouds'] });
    expect([...moves(day)]).toEqual(expect.arrayContaining(['sway', 'cross', 'spin', 'pulse']));
    // Every cloud's shadow crosses the hill in step with it.
    for (const cloud of day.bits.filter((b) => b.id.startsWith('cloud'))) {
      expect(day.bits.find((b) => b.id === cloud.id.replace('cloud', 'shade'))?.vars).toEqual(cloud.vars);
    }
    const night = view(at(11, 29, 19.5), { force: ['smoke'] });
    expect([...moves(night)]).toEqual(expect.arrayContaining(['sway', 'twinkle', 'glimmer', 'puff', 'spark', 'streak']));
    // Smoke is a wisp in a still picture and rising puffs in one that moves, never both.
    expect(night.bits.find((b) => b.id === 'smoke')?.when).toBe('still');
    expect(night.bits.filter((b) => b.move === 'puff').every((b) => b.when === 'moving')).toBe(true);
    expect(night.bits.filter((b) => b.move === 'streak' || b.move === 'spark').every((b) => b.when === 'moving')).toBe(true);
    // A foot to sway about is somewhere on the piece, near its bottom.
    for (const bit of [...day.bits, ...night.bits].filter((b) => b.move === 'sway' && /^(tree|pine|tuft|reeds)/.test(b.id))) {
      expect(parseFloat(bit.vars!['--oy']!), bit.id).toBeGreaterThan(80);
      expect(parseFloat(bit.vars!['--oy']!), bit.id).toBeLessThanOrEqual(100);
    }
  });

  it('shows what it is asked to, and says so', () => {
    const summer = view(at(6, 10, 15), { force: ['kite', 'butterflies', 'balloon', 'sheep', 'cat', 'walker', 'dog', 'clear'] });
    expect(summer.seen).toEqual(expect.arrayContaining(['kite', 'butterflies', 'balloon', 'sheep', 'cat', 'dog']));
    expect(summer.bits.map((b) => b.id)).toEqual(expect.arrayContaining(['kite', 'balloon', 'butterfly0']));
    const night = view(at(8, 12, 23), { force: ['owl', 'fox', 'fireflies', 'clear'] });
    expect(night.seen).toEqual(expect.arrayContaining(['owl', 'fox', 'fireflies', 'meteor']));
    expect(night.bits.filter((b) => b.move === 'firefly')).toHaveLength(10);
  });

  it('lays snow and lets it fall when there is snow', () => {
    const snowy = view(at(1, 14, 11), { force: ['snow', 'snowfall'] });
    expect(snowy.land.includes('var(--v-near-snow)')).toBe(true);
    expect(snowy.bits.filter((b) => b.move === 'fall')).toHaveLength(22);
    expect(snowy.seen).toContain('snowfall');
    const clear = view(at(1, 14, 11), { force: ['clear'] });
    expect(clear.land.includes('near-snow')).toBe(false);
    expect(clear.bits.some((b) => b.move === 'fall')).toBe(false);
    // Never in summer, whatever the day.
    for (let day = 1; day <= 30; day++) expect(view(at(7, day, 12)).land.includes('near-snow')).toBe(false);
  });

  it('keeps one picture’s gradients apart from another’s', () => {
    const made = view(at(11, 29, 20), { tag: 'one' });
    expect(made.sky.includes('id="one-sky"')).toBe(true);
    expect(made.sky.includes('url(#one-sky)')).toBe(true);
    expect(whole(made).includes('id="v-')).toBe(false);
  });

  it('turns the day’s visitors over from one day to the next', () => {
    const seen = new Set<string>();
    for (let day = 1; day <= 30; day++) for (const hour of [8, 12, 16, 19, 22]) for (const name of view(at(6, day, hour)).seen) seen.add(name);
    expect(seen.size).toBeGreaterThan(8);
    const some = Array.from({ length: 30 }, (_, i) => view(at(6, 1 + i, 12)).seen.length);
    expect(Math.min(...some)).toBeLessThan(Math.max(...some));
  });
});
