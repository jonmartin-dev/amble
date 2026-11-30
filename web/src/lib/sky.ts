// What the sky is doing, worked out from the clock and the calendar alone: no location is asked for
// and nothing is looked up. The moon and the turn of the year are right to within the hour
// anywhere. Sunrise and sunset are a guess for the middle latitudes, good to the hour or so, which
// is plenty for a picture and for one plain line about the day.

const DAY = 86_400_000;
const rad = (deg: number) => (deg * Math.PI) / 180;
const wrap = (x: number, by = 1) => ((x % by) + by) % by;
const clamp = (x: number) => Math.min(1, Math.max(0, x));

/** Days since noon UTC on January 1, 2000, which the almanac's formulas count from. */
const sinceJ2000 = (date: Date) => (date.getTime() - Date.UTC(2000, 0, 1, 12)) / DAY;

/** How far round its year the sun is, in degrees: 0 at the March equinox, 90 at the June solstice. */
export function sunLongitude(date: Date) {
  const n = sinceJ2000(date);
  const g = rad(357.528 + 0.9856003 * n);
  return wrap(280.46 + 0.9856474 * n + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g), 360);
}

/** The moon's place on the same circle, within about a third of a degree. */
function moonLongitude(date: Date) {
  const t = sinceJ2000(date) / 36525;
  const s = (at: number, rate: number) => Math.sin(rad(at + rate * t));
  const l =
    218.32 +
    481267.881 * t +
    6.29 * s(135, 477198.87) -
    1.27 * s(259.3, -413335.36) +
    0.66 * s(235.7, 890534.22) +
    0.21 * s(269.9, 954397.74) -
    0.19 * s(357.5, 35999.05) -
    0.11 * s(186.5, 966404.03);
  return wrap(l, 360);
}

/** Where the moon is in its month, 0 to 1: 0 new, 0.25 first quarter, 0.5 full, 0.75 last quarter. */
export function moonPhase(date: Date) {
  return wrap(moonLongitude(date) - sunLongitude(date), 360) / 360;
}

const SYNODIC = 29.530588853;

// The places south of the equator that people's clocks are set to. Their seasons run the other
// way round, and the moon's lit side faces the other way.
const SOUTH =
  /^(Australia|Antarctica|Brazil|Chile|America\/Argentina)\/|^(NZ|Pacific\/(Auckland|Chatham|Fiji|Tongatapu|Noumea|Easter|Rarotonga|Tahiti|Apia|Port_Moresby)|America\/(Sao_Paulo|Buenos_Aires|Santiago|Punta_Arenas|Montevideo|Asuncion|La_Paz|Lima|Bahia|Campo_Grande|Cuiaba|Recife|Maceio|Porto_Velho|Rio_Branco)|Africa\/(Johannesburg|Maputo|Harare|Windhoek|Gaborone|Maseru|Mbabane|Lusaka|Blantyre|Luanda|Lubumbashi|Dar_es_Salaam)|Indian\/(Mauritius|Reunion|Antananarivo)|Atlantic\/(Stanley|St_Helena|South_Georgia)|Asia\/(Jakarta|Makassar|Jayapura|Dili))$/;

/** Whether this device's time zone is one of the southern half's. */
export function southern(zone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  return SOUTH.test(zone);
}

/** How far through the year it is where this person lives, 0 to 1 from the spring equinox: 0.25 is midsummer, 0.75 midwinter. */
export function yearTurn(date: Date, south: boolean) {
  return wrap(sunLongitude(date) + (south ? 180 : 0), 360) / 360;
}

/** Whether clocks are an hour ahead for the summer on this date. */
function summerTime(date: Date) {
  const year = date.getFullYear();
  return date.getTimezoneOffset() < Math.max(new Date(year, 0, 1).getTimezoneOffset(), new Date(year, 6, 1).getTimezoneOffset());
}

export interface Sky {
  /** 0 to 1 through the year from the spring equinox, wherever this is. */
  turn: number;
  south: boolean;
  sun: {
    up: boolean;
    /** While it's up, 0 as it rises to 1 as it sets. Once it's down, 0 at sunset to 1 at sunrise. */
    across: number;
    /** 1 at midsummer noon, 0 on the horizon, down to -1 in the middle of the night. */
    height: number;
  };
  /** Hours since the sun came up, 0 to 24, and how many of them are daylight. */
  clock: number;
  daylight: number;
  /** 1 as the sun sits on the horizon, falling to 0 over the hour or so either side: the warm light. */
  glow: number;
  /** 0 while the sun's up, rising to 1 once the twilight has gone. */
  dark: number;
  /** Before the sun is at its highest (or its lowest, at night). */
  early: boolean;
  moon: {
    phase: number;
    /** How much of its face is lit, 0 to 1. */
    lit: number;
    up: boolean;
    /** While it's up, 0 as it rises to 1 as it sets. */
    across: number;
  };
}

/** The sky at a moment on this device's clock. */
export function skyAt(date: Date, south = southern()): Sky {
  const turn = yearTurn(date, south);
  const season = Math.sin(2 * Math.PI * turn);
  const noon = 12 + (summerTime(date) ? 1 : 0);
  const length = 12 + 2.7 * season;
  const rise = noon - length / 2;
  const set = noon + length / 2;
  const hour = date.getHours() + date.getMinutes() / 60;

  const up = hour >= rise && hour <= set;
  const across = up ? (hour - rise) / length : wrap(hour - set, 24) / (24 - length);
  const height = up ? Math.sin(Math.PI * across) * (0.68 + 0.32 * season) : -Math.sin(Math.PI * across);
  const fromEdge = up ? Math.min(hour - rise, set - hour) * 60 : Math.min(wrap(hour - set, 24), wrap(rise - hour, 24)) * 60;

  // The moon crosses the sky later each day by its phase: a new moon at noon, a full one at midnight.
  const phase = moonPhase(date);
  const fromHighest = wrap(hour - (noon + phase * 24) + 12, 24) - 12;
  const UP = 6.2;

  return {
    turn,
    south,
    sun: { up, across, height },
    clock: wrap(hour - rise, 24),
    daylight: length,
    glow: clamp(1 - fromEdge / (up ? 80 : 45)),
    dark: up ? 0 : clamp(fromEdge / 45),
    early: across < 0.5,
    moon: { phase, lit: (1 - Math.cos(2 * Math.PI * phase)) / 2, up: Math.abs(fromHighest) < UP, across: clamp((fromHighest + UP) / (2 * UP)) },
  };
}

/** The solstice or equinox that falls on this date here, if one does. */
function turningPoint(date: Date, south: boolean): 'equinox' | 'longest' | 'shortest' | null {
  const start = new Date(date);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const quarter = Math.floor(sunLongitude(end) / 90);
  if (Math.floor(sunLongitude(start) / 90) === quarter) return null;
  if (quarter % 2 === 0) return 'equinox';
  return (quarter === 1) !== south ? 'longest' : 'shortest';
}

// The year's steadiest meteor showers and the night each is at its best, give or take a day.
const SHOWERS: [month: number, day: number, name: string][] = [
  [1, 3, 'Quadrantid'],
  [4, 22, 'Lyrid'],
  [5, 5, 'Eta Aquariid'],
  [8, 12, 'Perseid'],
  [10, 21, 'Orionid'],
  [11, 17, 'Leonid'],
  [12, 13, 'Geminid'],
];

/** The meteor shower at its best on this date, if there is one. */
export function shower(date: Date) {
  return SHOWERS.find(([month, day]) => date.getMonth() + 1 === month && date.getDate() === day)?.[2] ?? null;
}

/** How many days until the longest or shortest day here, if it's within the next four weeks. */
function daysTo(which: 'longest' | 'shortest', date: Date, south: boolean) {
  const day = new Date(date);
  for (let days = 1; days <= 28; days++) {
    day.setDate(day.getDate() + 1);
    if (turningPoint(day, south) === which) return days;
  }
  return null;
}

const span = (days: number) => (days < 14 ? `${days} days` : `${Math.round(days / 7)} weeks`);

// What each month's full moon has long been called in the north. September's and October's swap
// names some years: the Harvest Moon is whichever falls nearest the autumn equinox.
const MOONS = ['Wolf', 'Snow', 'Worm', 'Pink', 'Flower', 'Strawberry', 'Buck', 'Sturgeon', 'Corn', 'Hunter’s', 'Beaver', 'Cold'];

function moonName(date: Date) {
  return Math.abs(sunLongitude(date) - 180) < 14.6 ? 'Harvest' : MOONS[date.getMonth()]!;
}

/**
 * What the sky is doing today, on the days it does something: the year turning, a meteor shower,
 * a full, new or half moon. True wherever it's read.
 */
export function skyEvent(date: Date, south = southern()) {
  const turning = turningPoint(date, south);
  if (turning === 'equinox') return 'Day and night are the same length today.';
  if (turning === 'longest') return 'Today is the longest day of the year.';
  if (turning === 'shortest') return 'Today is the shortest day of the year. They get longer from here.';

  const meteors = shower(date);
  if (meteors) return `The ${meteors} meteors are at their best around tonight.`;

  // The quarter the moon is in half a day before and half a day after. When they differ it turns
  // within the day. Asked of one evening after another, each turn falls to one evening and no
  // other, however fast the moon is going round.
  const quarter = (hours: number) => Math.floor(moonPhase(new Date(date.getTime() + hours * 3_600_000)) * 4);
  const turned = quarter(12);
  if (quarter(-12) === turned) return null;
  // Which month of the moon this is, so each of its turns is put a different way from the last.
  const month = Math.floor(date.getTime() / 86_400_000 / SYNODIC);
  const say = (lines: string[]) => lines[month % lines.length]!;
  if (turned === 2) return south ? say(FULL) : `Tonight’s full moon is the ${moonName(date)} Moon.`;
  if (turned === 0) return say(NEW);
  // A half moon comes round twice a month, so it only gets the line every other time.
  if (turned === 1) return month % 2 === 0 ? say(GROWING) : null;
  return month % 2 === 1 ? say(SHRINKING) : null;
}

// The moon's four turns, each said a few ways. All of it holds north and south of the equator.
const FULL = ['There’s a full moon tonight.', 'The moon is full tonight, and up from sunset to sunrise.', 'A full moon tonight. It rose as the sun went down.'];
const NEW = [
  'A new moon tonight, so the stars have the sky to themselves.',
  'The moon is new tonight. It was up all day beside the sun, out of sight.',
  'No moon tonight, which makes it a good night for stars.',
];
const GROWING = [
  'The moon is exactly half lit tonight.',
  'Half a moon tonight, and growing.',
  'Tonight’s half moon was at its highest around sunset.',
  'A week ago the moon was new. A week from now it will be full.',
];
const SHRINKING = [
  'Half a moon tonight, and shrinking.',
  'Tonight’s half moon doesn’t rise until about midnight.',
  'The moon is half lit tonight, on its way to new.',
  'A week ago the moon was full. In another week it will be new.',
];
// The moon on an ordinary night, growing or shrinking, said a few ways.
const WAXING = ['The moon is waxing tonight.', 'The moon is growing, night by night.', 'There’s a little more moon tonight than there was last night.'];
const WANING = ['The moon is waning tonight.', 'The moon is shrinking, night by night.', 'There’s a little less moon tonight than there was last night.'];

/** What the moon and the length of the days are doing on an ordinary day: a few lines to choose from. */
export function skyTrend(date: Date, south = southern()) {
  const phase = moonPhase(date);
  const waxing = phase < 0.5;
  const toNext = Math.max(1, Math.round((waxing ? 0.5 - phase : 1 - phase) * SYNODIC));
  const next = waxing ? 'Full moon' : 'New moon';
  const moon = (waxing ? WAXING : WANING)[Math.floor(date.getTime() / 86_400_000 / SYNODIC) % WAXING.length]!;
  const lines = [moon, toNext === 1 ? `${next} tomorrow.` : `${next} in ${toNext} days.`];

  // The days lengthen from midwinter to midsummer. On the way down, only the last month before
  // the shortest day is worth a line.
  const turn = yearTurn(date, south);
  const toLongest = daysTo('longest', date, south);
  const toShortest = daysTo('shortest', date, south);
  const [to, name] = toLongest ? [toLongest, 'longest'] : [toShortest, 'shortest'];
  if (to === 1) lines.push(`Tomorrow is the ${name} day.`);
  else if (to) lines.push(`${span(to)} to the ${name} day.`);
  else if (turn > 0.75 || turn < 0.25) lines.push('The days are getting longer.');
  return lines;
}

/** A repeatable run of numbers from 0 up to 1 for a seed, so a day's weather and visitors stay put however often they're drawn. */
export function rng(seed: string) {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
