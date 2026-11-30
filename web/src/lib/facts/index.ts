// Everything the line under Today's view can say that isn't worked out from the sky: what there
// is to say about whoever is in the picture, about the time of year, and more than a thousand
// small true things about nothing in particular. It's a file of its own, which the app fetches
// apart from the rest, the first time it's wanted (lib/almanac.ts asks).
//
// Every line has to be true and has to read calmly: plain words, no exclamation marks, 84
// characters at most. Every line here was checked against a reference page (an encyclopedia, a
// dictionary of word origins, a science agency) before it went in, and about four in ten of the
// first draft came out because a page contradicted them or none bore them out. A new line needs
// the same: a page that says it, as worded. almanac.test.ts holds them to the rest: no line
// twice, each one a sentence, none too long.
import { rng } from '../sky.ts';
import about from './about.ts';
import birds from './birds.ts';
import body from './body.ts';
import earth from './earth.ts';
import first from './first.ts';
import food from './food.ts';
import making from './making.ts';
import mammals from './mammals.ts';
import numbers from './numbers.ts';
import places from './places.ts';
import plants from './plants.ts';
import scales from './scales.ts';
import seasons from './seasons.ts';
import small from './small.ts';
import space from './space.ts';
import things from './things.ts';
import time from './time.ts';
import trees from './trees.ts';
import water from './water.ts';
import weather from './weather.ts';
import words from './words.ts';

export type Season = keyof typeof seasons;

export interface Facts {
  /** Who can be in the picture, most worth a mention first, and what there is to say about each. */
  about: [name: string, lines: string[]][];
  seasons: Record<Season, string[]>;
  /** The long walk: one line a day in this order, so none comes round again until all have had a turn. */
  walk: string[];
}

/** The lines by subject, for anything that wants to look at them that way (the tests do). */
export const TOPICS = { first, mammals, birds, small, water, scales, plants, trees, space, weather, earth, food, body, things, words, time, numbers, making, places };

// The walk is made a batch at a time. Each batch is shuffled (the same way every time) so that
// one day's line isn't about the same thing as the last, and a later batch goes after the ones
// before it. So new lines belong in a new batch, never in an old one: the days already gone by
// keep the lines they had, and nothing that was shown last month turns up again next week.
const BATCHES: string[][] = [Object.values(TOPICS).flat()];

function shuffled(lines: string[], seed: string) {
  const out = [...lines];
  const next = rng(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export const FACTS: Facts = { about, seasons, walk: BATCHES.flatMap((batch, i) => shuffled(batch, `walk ${i}`)) };
