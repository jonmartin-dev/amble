// The one line under Today's view once the day's done: something small and true to end on.
// A day the sky does something gets that (lib/sky.ts). Otherwise it's about whoever has turned
// up in the picture just now (lib/scene.ts), or the time of year, or the moon, or, most days,
// the next of more than a thousand lines about nothing in particular. It's settled by the day,
// so it reads the same however often it's looked at, and a line doesn't come round again until
// the others like it have had their turn.
//
// The lines themselves are in lib/facts, a file of their own that's fetched when first wanted.
import { isoDate, planningDate } from './dates.ts';
import type { Facts, Season } from './facts/index.ts';
import { rng, skyEvent, skyTrend, southern, yearTurn } from './sky.ts';

let got: Facts | null = null;
let asked: Promise<Facts> | null = null;

/** Fetches the lines, once. */
export function loadFacts(): Promise<Facts> {
  return (asked ??= import('./facts/index.ts').then((m) => (got = m.FACTS)));
}

/** The lines, if they've been fetched. */
export const factsNow = () => got;

// These stay for hours or days at a time, so they get the line on fewer of their days.
const LINGER = new Set(['cat', 'snowfall', 'birds']);

// The day the long walk starts from: the day it first went out.
const START = Date.UTC(2026, 10, 30) / 86_400_000;

/** The season as it looks outside, which runs a few weeks ahead of the equinoxes and solstices. */
function season(turn: number): Season {
  if (turn >= 0.945 || turn < 0.2) return 'spring';
  if (turn < 0.447) return 'summer';
  return turn < 0.692 ? 'autumn' : 'winter';
}

/**
 * One of some lines for a turn. Turns counted up one at a time go through every line before any
 * comes round again. Given the day's number on only some days, as a visitor's lines are, a line
 * still can't come up again within as many days as there are lines.
 */
function turnOf(lines: string[], turn: number) {
  const step = [37, 41, 43, 47].find((prime) => lines.length % prime !== 0)!;
  return lines[(turn * step) % lines.length]!;
}

// How many of a season's days go to its lines: about one in ten, so the fifteen or more lines a
// season has last it longer than a year.
const TURNS = 9;

/**
 * The season's line for a day, on the days that get one. A season is cut into nine parts and one
 * day in each, settled by the part, goes to the season. Each takes the next turn through the
 * season's lines, and a year picks up where the one before left off. So no line is said twice in
 * a season, and none comes round again until the rest have had their turn.
 */
function seasonLine(facts: Facts, number: number, south: boolean) {
  const at = (day: number) => season(yearTurn(new Date((day + 0.5) * 86_400_000), south));
  const name = at(number);
  let first = number;
  while (at(first - 1) === name) first--;
  let last = number;
  while (at(last + 1) === name) last++;
  const days = last - first + 1;
  const part = Math.floor(((number - first) * TURNS) / days);
  const from = Math.ceil((part * days) / TURNS);
  const to = Math.ceil(((part + 1) * days) / TURNS);
  // The year the season began in, which is the same all the way through one that runs past December.
  const year = new Date(first * 86_400_000).getUTCFullYear();
  if (number - first !== from + Math.floor(rng(`${name} ${year} ${part}`)() * (to - from))) return null;
  return turnOf(facts.seasons[name], year * TURNS + part);
}

export interface LineOptions {
  south?: boolean;
  /** What's in the picture just now, as the view lists it. */
  seen?: string[];
  /** The day the line is settled for. The planning day of the moment, unless given. */
  day?: string;
}

/** Today's line. */
export function dayLine(now: Date, facts: Facts, { south = southern(), seen = [], day = isoDate(planningDate(now)) }: LineOptions = {}) {
  // The sky as it will be this evening, so the day keeps one line from morning until the small
  // hours: a moon that turns in the afternoon is the day's from its first look, and isn't the next
  // morning's as well.
  const tonight = new Date(`${day}T21:00:00`);
  const event = skyEvent(tonight, south);
  if (event) return event;

  const number = Math.floor(Date.parse(`${day}T12:00:00Z`) / 86_400_000);
  // Whoever's in the picture gets the line on some of their days, not all of them: the same few
  // visitors come by often, and there's only so much to say about each. The less there is to say,
  // the fewer of their days, so two lines about sheep aren't said every time there are sheep.
  const about = facts.about.find(([name, lines]) => seen.includes(name) && rng(`${day} about ${name}`)() < Math.min(LINGER.has(name) ? 0.3 : 0.6, lines.length / 15));
  if (about) return turnOf(about[1], number);

  const ofSeason = seasonLine(facts, number, south);
  if (ofSeason) return ofSeason;
  if (rng(`${day} line`)() < 0.08) return turnOf(skyTrend(tonight, south), number);
  // One step along the walk for every day since it began, whatever the days between were given.
  const walk = facts.walk;
  return walk[(((number - START) % walk.length) + walk.length) % walk.length]!;
}
