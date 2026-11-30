// The view Today shows once the day is done: the app icon's hills, under a sky, weather and season
// that follow the clock and the calendar (lib/sky.ts), with a few visitors that come and go. It's
// SVG markup in the theme's own colors (the --v-* variables on .scene in styles.css), in three
// parts: the sky, the land in front of it, and small pieces laid over each that the page can move
// on their own (a cloud, smoke, falling snow) without drawing the rest again.
//
// Everything is worked out from the moment asked for and the day it belongs to, so the same minute
// always draws the same picture. The weather and who's about are settled for the day, each visitor
// keeps its own hours, and the light, the sun, the moon and the clouds move a little all the time.
import { isoDate, planningDate } from './dates.ts';
import { rng, shower, skyAt, southern } from './sky.ts';

export type Move = 'drift' | 'cross' | 'bob' | 'sway' | 'spin' | 'twinkle' | 'pulse' | 'glimmer' | 'streak' | 'puff' | 'spark' | 'fall' | 'leaf' | 'firefly' | 'flutter' | 'flicker';

/** A small piece of the picture on its own layer, so it can move without the rest being drawn again. */
export interface Bit {
  id: string;
  /** Laid over the sky, behind the land, or over the land in front of everything. */
  over: 'sky' | 'land';
  /** The part of the picture it's drawn in: x, y, width, height. */
  box: [x: number, y: number, width: number, height: number];
  body: string;
  move?: Move;
  /** What its movement needs to know: how long it takes, how far it goes, how late it starts. */
  vars?: Record<string, string>;
  /** For a piece that belongs only to a picture that moves (rising smoke), or only to a still one (a wisp). */
  when?: 'moving' | 'still';
}

export interface View {
  sky: string;
  land: string;
  bits: Bit[];
  /** Who and what has turned up in it, for the line underneath (lib/almanac.ts). */
  seen: string[];
}

export interface ViewOptions {
  south?: boolean;
  /** The day the weather and the visitors are drawn for. The planning day of the moment, unless given. */
  day?: string;
  /** Weather and visitors to draw whatever the day turned up, for looking at each one. */
  force?: string[];
  /** What this picture's gradients are named by, so a second one on the page keeps its own. */
  tag?: string;
}

export const WIDTH = 360;
export const HEIGHT = 220;

const v = (name: string) => `var(--v-${name})`;
const f = (x: number) => String(Math.round(x * 100) / 100);
const clamp = (x: number) => Math.min(1, Math.max(0, x));
const wrap = (x: number, by = 1) => ((x % by) + by) % by;
/** 0 up to `from`, 1 from `to` on, and a straight line between. */
const ramp = (x: number, from: number, to: number) => clamp((x - from) / (to - from));

/** A share of one color in another, 0 to 1. */
function blend(a: string, share: number, b: string) {
  const pct = Math.round(share * 100);
  return pct >= 100 ? a : pct <= 0 ? b : `color-mix(in oklab, ${a} ${pct}%, ${b})`;
}

/** Something drawn around its own feet, stood at a place in the picture. */
const place = (x: number, y: number, body: string, scale = 1, flip = false) =>
  `<g transform="translate(${f(x)} ${f(y)}) scale(${f(flip ? -scale : scale)} ${f(scale)})">${body}</g>`;

type Curve = [x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number][];

// The far mountains, the app icon's two hills, and the middle of the path up the near one.
const RIDGE: Curve = [
  [-20, 140, 10, 128, 40, 112, 62, 98],
  [62, 98, 74, 90, 84, 83, 94, 84],
  [94, 84, 106, 85, 116, 96, 130, 100],
  [130, 100, 160, 108, 200, 110, 226, 92],
  [226, 92, 240, 82, 252, 64, 268, 64],
  [268, 64, 284, 64, 296, 84, 312, 96],
  [312, 96, 326, 106, 350, 112, 380, 116],
];
const FAR: Curve = [
  [-20, 150, 60, 120, 130, 78, 190, 80],
  [190, 80, 250, 82, 320, 108, 380, 120],
];
const NEAR: Curve = [
  [-20, 190, 40, 158, 88, 128, 132, 130],
  [132, 130, 190, 132, 240, 172, 380, 162],
];
const MIDDLE: Curve = [
  [150, 142, 200, 140, 250, 125, 300, 122],
  [300, 122, 335, 120, 362, 129, 380, 137],
];
const WALK: Curve = [
  [161, 236, 148, 206, 194, 197, 172, 170],
  [172, 170, 160, 156, 146, 144, 138.5, 131.5],
];
const PATH = 'M150 240C140 206 190 196 168 172C156 158 142 144 136 131L141 131C148 143 166 154 176 168C200 198 156 208 172 240Z';

/** A hill's shape: along its top, then down and back under the picture. */
const hill = (curve: Curve) => `M${curve[0]![0]} ${curve[0]![1]}${curve.map((c) => `C${c.slice(2).join(' ')}`).join('')}V240H-20Z`;

const cubic = (a: number, b: number, c: number, d: number, t: number) => (1 - t) ** 3 * a + 3 * (1 - t) ** 2 * t * b + 3 * (1 - t) * t * t * c + t ** 3 * d;

/** How high a hill's top is at a place along the picture. */
function crest(curve: Curve, x: number) {
  const c = curve.find((s) => x <= s[6]) ?? curve.at(-1)!;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2;
    if (cubic(c[0], c[2], c[4], c[6], mid) < x) lo = mid;
    else hi = mid;
  }
  return cubic(c[1], c[3], c[5], c[7], lo);
}

/** A point some way along the path, 0 at the bottom of the picture to 1 at the top of the hill. */
function along(curve: Curve, at: number): [number, number] {
  const scaled = clamp(at) * curve.length;
  const c = curve[Math.min(curve.length - 1, Math.floor(scaled))]!;
  const t = scaled - Math.min(curve.length - 1, Math.floor(scaled));
  return [cubic(c[0], c[2], c[4], c[6], t), cubic(c[1], c[3], c[5], c[7], t)];
}

// The stars are the same every night, as they would be over one place. Among them is the Plough
// in the north and the Southern Cross in the south, for anyone who looks.
const STARS: [x: number, y: number, r: number][] = (() => {
  const r = rng('stars');
  return Array.from({ length: 58 }, () => [6 + r() * 348, 5 + r() ** 1.5 * 120, 0.5 + r() ** 2.4 * 1.2] as [number, number, number]);
})();
const turned = (points: number[][], by: number, scale: number, x: number, y: number) =>
  points.map(([px, py]) => [x + scale * (px! * Math.cos(by) - py! * Math.sin(by)), y + scale * (px! * Math.sin(by) + py! * Math.cos(by))] as [number, number]);
const PLOUGH = turned([[0, 0], [6, -1.2], [6.6, 2.8], [1, 3.4], [-3.6, -1], [-7, -1.6], [-10.6, 0.4]], -0.3, 2.5, 76, 30);
const CROSS = turned([[0, 6], [0, -5], [-3.6, 0.4], [3.1, -1], [1.5, 2]], 0.25, 2.3, 292, 36);

const CLOUDS = [
  { d: 'M9 14a13 13 0 0 1 25-5a10 10 0 0 1 17 8a9 9 0 0 1-3 17H13a10 10 0 0 1-4-20Z', w: 56, h: 36 },
  { d: 'M7 10a9 9 0 0 1 17-3a7 7 0 0 1 12 6a6 6 0 0 1-2 12H9a7 7 0 0 1-2-15Z', w: 40, h: 27 },
];

// Where leaves sit on a tree that's only partly in leaf, in the order they come out.
const LEAVES: [x: number, y: number][] = (() => {
  const r = rng('leaves');
  return Array.from({ length: 34 }, () => {
    const turn = r() * 2 * Math.PI;
    const out = 0.35 + 0.65 * Math.sqrt(r());
    return [Math.cos(turn) * 16 * out, -30 + Math.sin(turn) * 14 * out] as [number, number];
  });
})();
const BLOOMS = [[-8, -34], [2, -40], [9, -29], [-13, -24], [0, -27], [8, -19], [-5, -18], [12, -36], [-3, -43]];

interface TreeLook {
  ink: string;
  leaf: string;
  /** How full its leaves are, 0 bare to 1. */
  leaves: number;
  bloom?: string | null;
  snow?: string | null;
  fruit?: string | null;
}

/** A round tree: full in summer, thinning to bare branches, budding and blossoming in spring. */
function tree(x: number, y: number, scale: number, { ink, leaf, leaves, bloom, snow, fruit }: TreeLook) {
  const trunk = `<path d="M-1.9 2L-1.4 -22H1.4L1.9 2Z" fill="${ink}"/>`;
  const limbs = 'M0 -18L-9 -30M0 -14L10 -27M0 -22L3 -36M-5 -24L-11 -24M5 -21L12 -19';
  let crown: string;
  if (leaves >= 0.75) {
    crown = `<circle cx="0" cy="-30" r="15" fill="${leaf}"/><circle cx="-10" cy="-23" r="9" fill="${leaf}"/><circle cx="10" cy="-22" r="8" fill="${leaf}"/>`;
  } else {
    const full = leaves / 0.75;
    const count = Math.round(full * LEAVES.length);
    crown =
      `<path d="${limbs}" fill="none" stroke="${ink}" stroke-width="2" stroke-linecap="round"/>` +
      (snow ? `<path d="${limbs}" fill="none" stroke="${snow}" stroke-width="1.1" stroke-linecap="round" transform="translate(-0.5 -1.1)"/>` : '') +
      LEAVES.slice(0, count)
        .map(([cx, cy]) => `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(2.1 + 2.3 * full)}" fill="${leaf}"/>`)
        .join('');
  }
  const blooms = bloom
    ? BLOOMS.map(([cx, cy]) => `<circle cx="${cx}" cy="${cy}" r="2.3" fill="${bloom}"/>`).join('')
    : '';
  const fruits = fruit && leaves >= 0.75 ? BLOOMS.slice(0, 7).map(([cx, cy]) => `<circle cx="${cx! + 1.5}" cy="${cy! + 2}" r="1.7" fill="${fruit}"/>`).join('') : '';
  return place(x, y, trunk + crown + blooms + fruits, scale);
}

/** A pine, green all year, with snow on its boughs when there's snow about. */
function pine(x: number, y: number, scale: number, fill: string, trunk: string, snow?: string | null) {
  return place(
    x,
    y,
    `<rect x="-1.5" y="-3" width="3" height="5" fill="${trunk}"/>` +
      `<path d="M0 -36L8 -22H-8ZM0 -28L11 -11H-11ZM0 -19L13.5 -1H-13.5Z" fill="${fill}"/>` +
      (snow ? `<path d="M0 -36L4 -29Q0 -31 -4 -29ZM0 -28L5.5 -19.5Q0 -22 -5.5 -19.5ZM0 -19L7 -10Q0 -13 -7 -10Z" fill="${snow}"/>` : ''),
    scale,
  );
}

interface CabinLook {
  wall: string;
  roof: string;
  door: string;
  pane: string;
  /** The light at the door, once it's dark. */
  porch?: string | null;
  snow?: string | null;
  /** A string of lights along the roof, in these colors. */
  lights?: string[] | null;
  /** Flowers in a box under the window, in these colors. */
  box?: string[] | null;
  /** A wreath on the door: its green and its bow. */
  wreath?: [string, string] | null;
  /** Logs stacked against the wall. */
  logs?: string | null;
}

function cabin({ wall, roof, door, pane, porch, snow, lights, box, wreath, logs }: CabinLook) {
  const eaves = 'M-19.5 -17L0 -34L19.5 -17';
  return (
    `<rect x="7" y="-34" width="5" height="12" fill="${wall}"/>` +
    (snow ? `<rect x="6.3" y="-35.2" width="6.4" height="2.2" rx="1.1" fill="${snow}"/>` : '') +
    `<path d="M-17 -17L0 -32.5L17 -17Z" fill="${wall}"/><rect x="-15" y="-18" width="30" height="18" fill="${wall}"/>` +
    `<path d="${eaves}" fill="none" stroke="${roof}" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>` +
    (snow ? `<path d="${eaves}" fill="none" stroke="${snow}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" transform="translate(0 -1.3)"/>` : '') +
    `<circle cx="0" cy="-23.5" r="2.2" fill="${pane}"/>` +
    `<rect x="-11" y="-13" width="9" height="8" rx="1" fill="${pane}"/><path d="M-6.5 -13V-5M-11 -9H-2" stroke="${wall}" stroke-width="0.9"/>` +
    `<rect x="4" y="-12.5" width="7" height="12.5" rx="1" fill="${door}"/><circle cx="9.3" cy="-6" r="0.6" fill="${pane}"/>` +
    `<rect x="2.5" y="-1.2" width="10" height="1.8" rx="0.6" fill="${roof}"/>` +
    (box ? `<rect x="-11.8" y="-5" width="10.6" height="1.9" rx="0.5" fill="${roof}"/>${box.map((c, i) => `<circle cx="${f(-10.2 + i * 2.5)}" cy="-5.5" r="1.05" fill="${c}"/>`).join('')}` : '') +
    (wreath ? `<circle cx="7.5" cy="-8.6" r="1.7" fill="none" stroke="${wreath[0]}" stroke-width="1.1"/><circle cx="7.5" cy="-7" r="0.6" fill="${wreath[1]}"/>` : '') +
    (logs
      ? [[-19.6, -1.4], [-17, -1.4], [-22.2, -1.4], [-18.3, -3.7], [-20.9, -3.7], [-19.6, -6]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.35" fill="${logs}" stroke="${wall}" stroke-width="0.35"/>`).join('') +
        (snow ? `<path d="M-21.2 -7.2Q-19.6 -8.6 -18 -7.2" fill="none" stroke="${snow}" stroke-width="1.1" stroke-linecap="round"/>` : '')
      : '') +
    (porch ? `<circle cx="13" cy="-13.5" r="1" fill="${porch}"/>` : '') +
    (lights
      ? [-16, -11.5, -7, -2.5, 2.5, 7, 11.5, 16]
          .map((x, i) => `<circle cx="${x}" cy="${f(-17 - (19.5 - Math.abs(x)) * 0.872 + 2.6)}" r="0.95" fill="${lights[i % lights.length]}"/>`)
          .join('')
      : '')
  );
}

const deer = (ink: string, tail: string) =>
  `<g fill="${ink}"><ellipse cx="0" cy="-8.2" rx="6" ry="3"/><path d="M3.5 -9.5L6.2 -14.6L8.2 -14L6 -7.6Z"/>` +
  `<ellipse cx="8.4" cy="-15.2" rx="2.5" ry="1.5" transform="rotate(18 8.4 -15.2)"/><path d="M6.6 -16.2L5.4 -18.4L7.4 -17Z"/></g>` +
  `<path d="M7.4 -16.4L6.6 -20.4M7 -18.6L8.8 -20.2M6.8 -19.6L5.2 -20.8" fill="none" stroke="${ink}" stroke-width="0.7" stroke-linecap="round"/>` +
  `<path d="M-4.2 -6.5V0M-2.4 -6V0M2.6 -6V0M4.2 -6.5V0" fill="none" stroke="${ink}" stroke-width="1.1" stroke-linecap="round"/>` +
  `<circle cx="-6.2" cy="-9.4" r="1.1" fill="${tail}"/>`;

const fox = (fur: string, tip: string, legs: string) =>
  `<path d="M-4.6 -4.2C-10.5 -4.4 -12.5 -8 -10.5 -10.6C-9.6 -8 -7.6 -6.6 -4.6 -6.2Z" fill="${fur}"/><circle cx="-10.6" cy="-9.7" r="1.3" fill="${tip}"/>` +
  `<path d="M-3.4 -2.6V0M-1.8 -2.4V0M2.4 -2.4V0M3.8 -2.6V0" fill="none" stroke="${legs}" stroke-width="1" stroke-linecap="round"/>` +
  `<ellipse cx="0" cy="-4.4" rx="5.6" ry="2.5" fill="${fur}"/><path d="M3.6 -6.8L9.8 -4.4L4.4 -2.4Z" fill="${fur}"/><path d="M3.6 -6.2L4.1 -9.4L6.2 -6.4Z" fill="${fur}"/>`;

const cat = (fur: string) =>
  `<path d="M2.6 -0.5C6.4 -0.2 7 -3.2 5.2 -4.2" fill="none" stroke="${fur}" stroke-width="1.3" stroke-linecap="round"/>` +
  `<path d="M-3 0C-3.6 -4.2 -1.6 -6.4 0.2 -6.4C2.2 -6.4 3.2 -3 3 0Z" fill="${fur}"/><circle cx="0.8" cy="-7.6" r="2.2" fill="${fur}"/>` +
  `<path d="M-1.2 -8.6L-0.9 -11L0.5 -9.4ZM1.4 -9.5L2.7 -11L2.9 -8.6Z" fill="${fur}"/>`;

const rabbit = (fur: string) =>
  `<ellipse cx="0" cy="-2.5" rx="3.3" ry="2.5" fill="${fur}"/><circle cx="3" cy="-4.8" r="1.8" fill="${fur}"/>` +
  `<ellipse cx="2.4" cy="-8" rx="0.75" ry="2.3" transform="rotate(-12 2.4 -8)" fill="${fur}"/><ellipse cx="3.7" cy="-7.8" rx="0.75" ry="2.3" transform="rotate(10 3.7 -7.8)" fill="${fur}"/>` +
  `<circle cx="-3.2" cy="-2.8" r="1.1" fill="${fur}"/>`;

const sheep = (wool: string, dark: string) =>
  `<path d="M-2.2 -1.8V0M2 -1.8V0" fill="none" stroke="${dark}" stroke-width="0.9" stroke-linecap="round"/>` +
  `<circle cx="-2" cy="-3.4" r="2.2" fill="${wool}"/><circle cx="0.6" cy="-4" r="2.4" fill="${wool}"/><circle cx="2.4" cy="-3.2" r="2" fill="${wool}"/>` +
  `<ellipse cx="4.3" cy="-3.6" rx="1.3" ry="1.1" fill="${dark}"/>`;

const owl = (body: string, eye: string) =>
  `<ellipse cx="0" cy="-4" rx="2.9" ry="4" fill="${body}"/><path d="M-2.4 -6.6L-2.8 -9L-0.8 -7.4ZM2.4 -6.6L2.8 -9L0.8 -7.4Z" fill="${body}"/>` +
  `<circle cx="-1.1" cy="-5.4" r="1.05" fill="${eye}"/><circle cx="1.1" cy="-5.4" r="1.05" fill="${eye}"/>` +
  `<circle cx="-1.1" cy="-5.4" r="0.45" fill="${body}"/><circle cx="1.1" cy="-5.4" r="0.45" fill="${body}"/>`;

/** Someone out for an amble, in a coat and a hat, with a lantern once the light's going. */
const walker = (ink: string, coat: string, hat: string, lantern?: string | null) =>
  `<path d="M-0.9 -4.2L-1.7 0M0.9 -4.2L1.9 0" fill="none" stroke="${ink}" stroke-width="1.2" stroke-linecap="round"/>` +
  `<rect x="-2.1" y="-9.6" width="4.2" height="6" rx="2" fill="${coat}"/><circle cx="0" cy="-11.4" r="1.9" fill="${ink}"/>` +
  `<path d="M-2.1 -11.8a2.1 2.1 0 0 1 4.2 0Z" fill="${hat}"/>` +
  (lantern ? `<circle cx="3.6" cy="-4.8" r="1" fill="${lantern}"/>` : '');

const dog = (fur: string) =>
  `<path d="M-2.6 -3L-3.8 -5.2M-1.6 -1.6V0M1.4 -1.6V0" fill="none" stroke="${fur}" stroke-width="0.9" stroke-linecap="round"/>` +
  `<ellipse cx="0" cy="-2.6" rx="2.7" ry="1.4" fill="${fur}"/><circle cx="2.8" cy="-3.9" r="1.3" fill="${fur}"/><path d="M2.2 -4.8L2 -6.2L3.2 -5Z" fill="${fur}"/>`;

const snowman = (snow: string, edge: string, ink: string, scarf: string, nose: string) =>
  [[-4, 4.2], [-10, 3.1], [-14.8, 2.3]].map(([cy, r]) => `<circle cx="0" cy="${cy}" r="${r}" fill="${snow}" stroke="${edge}" stroke-width="0.5"/>`).join('') +
  `<path d="M-2.6 -10.6L-6.4 -13M2.6 -10.6L6.4 -13" fill="none" stroke="${ink}" stroke-width="0.7" stroke-linecap="round"/>` +
  `<path d="M-2.2 -12.7Q0 -11.7 2.2 -12.7M1.6 -12.3L2.4 -9.8" fill="none" stroke="${scarf}" stroke-width="1.4" stroke-linecap="round"/>` +
  `<circle cx="-0.8" cy="-15.3" r="0.35" fill="${ink}"/><circle cx="0.8" cy="-15.3" r="0.35" fill="${ink}"/><path d="M0 -14.7L2.1 -14.3L0 -14Z" fill="${nose}"/>` +
  `<path d="M-2.5 -16.7H2.5M-1.5 -16.7V-19.3H1.5V-16.7Z" fill="${ink}" stroke="${ink}" stroke-width="0.7" stroke-linejoin="round"/>`;

const balloon = (main: string, stripe: string, ink: string) =>
  `<path d="M0 -22C9 -22 13 -14 11 -7C9.5 -2.5 4 1 2.2 4H-2.2C-4 1 -9.5 -2.5 -11 -7C-13 -14 -9 -22 0 -22Z" fill="${main}"/>` +
  `<path d="M0 -22C4 -22 5 -12 4 -6C3.2 -2 1.5 1 1 4H-1C-1.5 1 -3.2 -2 -4 -6C-5 -12 -4 -22 0 -22Z" fill="${stripe}"/>` +
  `<path d="M-2.2 4L-1.8 7.2M2.2 4L1.8 7.2" fill="none" stroke="${ink}" stroke-width="0.5"/><rect x="-2.2" y="7" width="4.4" height="3.2" rx="0.9" fill="${ink}"/>`;

const bird = (x: number, y: number, ink: string, size = 1) =>
  `<path d="M${f(x - 5 * size)} ${f(y - 2 * size)}q${f(3 * size)} ${f(-size)} ${f(5 * size)} ${f(2 * size)}q${f(2 * size)} ${f(-3 * size)} ${f(5 * size)} ${f(-2 * size)}" fill="none" stroke="${ink}" stroke-width="1.5" stroke-linecap="round" opacity="0.7"/>`;

/** The lit part of the moon: the lit edge's half circle, closed by the half ellipse where the light ends. */
function litMoon(cx: number, cy: number, r: number, phase: number) {
  const waxing = phase < 0.5;
  const k = Math.cos(2 * Math.PI * phase);
  const rx = Math.max(Math.abs(k) * r, 0.01);
  return `M${f(cx)} ${f(cy - r)}A${r} ${r} 0 0 ${waxing ? 1 : 0} ${f(cx)} ${f(cy + r)}A${f(rx)} ${r} 0 0 ${k > 0 === waxing ? 0 : 1} ${f(cx)} ${f(cy - r)}Z`;
}

/** The view at a moment. */
export function view(now: Date, { south = southern(), day = isoDate(planningDate(now)), force = [], tag = 'v' }: ViewOptions = {}): View {
  const sky = skyAt(now, south);
  const { turn, glow, dark, sun, moon, clock, daylight } = sky;
  const season = Math.sin(2 * Math.PI * turn);
  const has = (name: string) => force.includes(name);
  const roll = (name: string) => rng(`${day} ${name}`);
  /**
   * How far through its stay a visitor is, 0 to 1, or null while it isn't out. Each has its odds of
   * coming at all today, and stays for some hours somewhere between two times, counted in hours
   * since sunrise.
   */
  const stay = (name: string, odds: number, from: number, to: number, hours: number) => {
    const r = roll(name);
    const comes = r() < odds;
    const at = wrap(clock - (from + r() * Math.max(0, to - from - hours)), 24) / hours;
    if (has(name)) return at < 1 ? at : 0.5;
    return comes && at < 1 ? at : null;
  };
  const inSeason = (from: number, to: number) => (from <= to ? turn >= from && turn <= to : turn >= from || turn <= to);

  // The year: when the trees are in leaf, turning and bare, and when snow can lie. Snow comes
  // and goes in spells of a few days.
  const leaves = turn > 0.97 || turn < 0.09 ? ramp(wrap(turn + 0.03), 0, 0.12) : turn <= 0.57 ? 1 : 1 - ramp(turn, 0.57, 0.7);
  const golden = turn < 0.75 ? ramp(turn, 0.47, 0.57) : 0;
  const fresh = turn > 0.95 || turn < 0.5 ? 1 - ramp(wrap(turn + 0.05), 0.15, 0.27) : 0;
  const blossom = inSeason(0.02, 0.13);
  const spell = Math.floor(Date.parse(`${day}T12:00:00Z`) / 86_400_000 / 4);
  const snowOdds = ramp(turn, 0.69, 0.78) * (1 - ramp(turn, 0.88, 0.96)) * 0.8;
  const snow = has('snow') || (!has('clear') && rng(`snow ${spell}`)() < snowOdds);
  const snowing = has('snowfall') || (snow && !has('clear') && roll('snowfall')() < 0.45);
  const cold = inSeason(0.58, 0.06);

  // The light. Things on the land darken toward night, and lamps don't.
  const lit = (name: string) => blend(v(`${name}-night`), dark, v(name));
  const skyTop = sun.up ? blend(v('dawn'), glow ** 1.5, v('sky')) : blend(v('night'), dark ** 0.7, v('dawn'));
  const skyLow = sun.up ? blend(v('dawn-low'), glow ** 0.6, v('sky-low')) : blend(v('night-low'), dark ** 1.6, v('dawn-low'));
  const dim = (color: string, by = 0.6) => blend(v('near-night'), dark * by, color);
  const ink = lit('ink');
  const rust = v('rust');
  const far = lit(snow ? 'far-snow' : 'far');
  const near = snow ? lit('near-snow') : dim(blend(v('gold'), golden * (1 - ramp(turn, 0.66, 0.74)) * 0.07, blend(v('far'), fresh * 0.16, v('near'))), 1);
  const trail = lit(snow ? 'trail-snow' : 'trail');
  const ridge = blend(far, 0.52, skyLow);
  const snowColor = dim(v('snow'), 0.5);
  const leaf = dim(blend(v('gold'), golden, blend(v('far'), fresh * 0.6, lit('leafy'))), 0.45);
  const pineFill = dim(blend(ink, 0.42, v('leafy')), 0.35);
  const front = snow ? blend(far, 0.3, near) : blend(ink, 0.34, near);
  const lamp = v('lamp');
  const pop = dim(v('pop'));

  const bits: Bit[] = [];
  const seen: string[] = [];
  const breeze = rng('breeze');
  /** Something rooted, swaying a little about its foot: where it stands, its size, how far it leans and how many seconds a lean takes. */
  const rooted = (id: string, box: Bit['box'], footX: number, footY: number, body: string, lean: number, time: number): Bit => ({
    id,
    over: 'land',
    box,
    body,
    move: 'sway',
    vars: { '--ox': `${f(((footX - box[0]) / box[2]) * 100)}%`, '--oy': `${f(((footY - box[1]) / box[3]) * 100)}%`, '--a': `${f(lean)}deg`, '--t': `${f(time * 4.4 * (0.85 + breeze() * 0.3))}s`, '--d': `${f(-breeze() * time * 4.4)}s` },
  });
  /** What carries something from off one side of the picture to off the other, starting from where it's drawn. */
  const crossing = (x: number, width: number, time: number) => {
    const from = -(x + width + 12);
    const to = WIDTH - x + 12;
    return { '--from': `${f(from / 3.6)}cqw`, '--to': `${f(to / 3.6)}cqw`, '--t': `${f(time)}s`, '--d': `${f((from / (to - from)) * time)}s` };
  };
  const skyParts: string[] = [];
  const land: string[] = [];

  // --- The sky.
  skyParts.push(
    `<defs><linearGradient id="${tag}-sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${skyTop}"/><stop offset="1" stop-color="${skyLow}"/></linearGradient>` +
      `<radialGradient id="${tag}-halo"><stop offset="0" stop-color="${v('sun')}" stop-opacity="0.55"/><stop offset="1" stop-color="${v('sun')}" stop-opacity="0"/></radialGradient>` +
      `<radialGradient id="${tag}-moonlight"><stop offset="0.3" stop-color="${v('moon')}" stop-opacity="0.3"/><stop offset="1" stop-color="${v('moon')}" stop-opacity="0"/></radialGradient></defs>` +
      `<rect width="${WIDTH}" height="150" fill="url(#${tag}-sky)"/><rect y="149" width="${WIDTH}" height="${HEIGHT - 149}" fill="${skyLow}"/>`,
  );

  // The moon is up for about half the day, later each day through its month, so some nights
  // have none and some mornings have a pale one in a blue sky.
  const moonAt: [number, number] = [(south ? 330 - moon.across * 300 : 30 + moon.across * 300), 120 - Math.sin(Math.PI * moon.across) * 74];
  const moonOut = moon.up && moon.lit > 0.03 && (dark > 0.25 || moon.lit > 0.12);
  const moonlight = moonOut ? dark * moon.lit : 0;

  if (stay('rainbow', 0.06, daylight * 0.5, daylight - 0.5, 0.8) !== null && sun.up && (has('rainbow') || (!snow && inSeason(0, 0.5)))) {
    seen.push('rainbow');
    const bands = [v('gold'), v('sun'), v('leafy'), v('pop')];
    skyParts.push(`<g fill="none" stroke-width="3.2" opacity="0.38">${bands.map((c, i) => `<path d="M${64 + i * 3.2} 190A${126 - i * 3.2} ${126 - i * 3.2} 0 0 1 ${316 - i * 3.2} 190" stroke="${c}"/>`).join('')}</g>`);
  }

  // The stars. The faint ones shimmer in a few groups, each to its own slow rhythm, and the
  // brighter ones twinkle one by one, the brightest with a glint.
  if (dark > 0.12) {
    const shown = dark * (1 - 0.5 * moonlight);
    const clear = (x: number, y: number) => !moonOut || Math.hypot(x - moonAt[0], y - moonAt[1]) > 24;
    const few = STARS.filter(([x, y], i) => clear(x, y) && i / STARS.length < 1.15 - 0.55 * moonlight);
    const bright = [...few].sort((a, b) => b[2] - a[2]).slice(0, 16);
    const faint = few.filter((star) => !bright.includes(star));
    const figure = (south ? CROSS : PLOUGH).filter(([x, y]) => clear(x, y));
    const r = rng('twinkle');
    const GROUPS = 5;
    for (let group = 0; group <= GROUPS; group++) {
      const dots = group === GROUPS ? figure.map(([x, y]) => [x, y, 1.35]) : faint.filter((_, i) => i % GROUPS === group);
      bits.push({
        id: `stars${group}`,
        over: 'sky',
        box: [0, 0, WIDTH, 128],
        body: `<g fill="${v('star')}" opacity="${f(shown)}">${dots.map(([x, y, size]) => `<circle cx="${f(x!)}" cy="${f(y!)}" r="${f(size!)}"/>`).join('')}</g>`,
        move: 'twinkle',
        vars: { '--t': `${f(18 + r() * 14)}s`, '--d': `${f(-r() * 30)}s`, '--low': group === GROUPS ? '0.7' : '0.45' },
      });
    }
    bright.forEach(([x, y, size], i) => {
      const glint = i < 5 ? `<path d="M${f(x)} ${f(y - 3.4)}Q${f(x)} ${f(y)} ${f(x + 3.4)} ${f(y)}Q${f(x)} ${f(y)} ${f(x)} ${f(y + 3.4)}Q${f(x)} ${f(y)} ${f(x - 3.4)} ${f(y)}Q${f(x)} ${f(y)} ${f(x)} ${f(y - 3.4)}Z" opacity="0.7"/>` : '';
      bits.push({
        id: `twinkle${i}`,
        over: 'sky',
        box: [x - 4, y - 4, 8, 8],
        body: `<g fill="${v('star')}" opacity="${f(shown)}">${glint}<circle cx="${f(x)}" cy="${f(y)}" r="${f(size + 0.1)}"/></g>`,
        move: 'twinkle',
        vars: { '--t': `${f(8 + r() * 9)}s`, '--d': `${f(-r() * 17)}s`, '--low': f(0.12 + r() * 0.25), '--small': '0.55' },
      });
    });
  }

  // The sun crosses from one side to the other (the other way round in the south), higher in
  // summer, and swells and warms as it nears the horizon.
  if (sun.up || glow > 0) {
    const across = sun.up ? sun.across : sky.early ? 1 : 0;
    const x = south ? 338 - across * 316 : 22 + across * 316;
    const y = 132 - (20 * (x - 22)) / 316 - (sun.up ? Math.sin(Math.PI * across) * (79 + 17 * season) : -14 * dark);
    const r = 17 + 13 * glow;
    const reach = 58 + 40 * glow;
    const light = sun.up ? 1 : 1 - dark;
    const rays = Array.from({ length: 9 }, (_, i) => `<path d="M0 ${f(-r - 7)}L4.6 ${f(-reach)}L-4.6 ${f(-reach)}Z" transform="rotate(${i * 40})"/>`).join('');
    bits.push(
      { id: 'rays', over: 'sky', box: [x - reach - 2, y - reach - 2, 2 * reach + 4, 2 * reach + 4], body: `<g transform="translate(${f(x)} ${f(y)})" fill="${v('sun')}" opacity="${f((0.05 + 0.15 * glow) * light)}">${rays}</g>`, move: 'spin', vars: { '--t': '200s' } },
      {
        id: 'halo',
        over: 'sky',
        box: [x - reach, y - reach, 2 * reach, 2 * reach],
        body: `<circle cx="${f(x)}" cy="${f(y)}" r="${f(reach)}" fill="url(#${tag}-halo)" opacity="${f((0.45 + 0.55 * glow) * light)}"/>`,
        move: 'pulse',
        vars: { '--t': '7s', '--d': '0s', '--low': '0.72' },
      },
    );
    skyParts.push(`<g class="scene-orb"><circle cx="${f(x)}" cy="${f(y)}" r="${f(r)}" fill="${blend(v('sun-low'), glow, v('sun'))}"/></g>`);
  }
  if (moonOut) {
    const [x, y] = moonAt;
    const r = 15;
    const shape = `<path d="${litMoon(x, y, r, moon.phase)}"${south ? ` transform="matrix(-1 0 0 1 ${f(2 * x)} 0)"` : ''}`;
    if (dark > 0.25) {
      bits.push(
        { id: 'moonhalo', over: 'sky', box: [x - r * 3.4, y - r * 3.4, r * 6.8, r * 6.8], body: `<circle cx="${f(x)}" cy="${f(y)}" r="${f(r * 3.4)}" fill="url(#${tag}-moonlight)" opacity="${f(moonlight)}"/>`, move: 'pulse', vars: { '--t': '9s', '--d': '0s', '--low': '0.55' } },
        {
          id: 'moonwash',
          over: 'land',
          box: [x - 160, 50, 320, 200],
          body:
            `<defs><radialGradient id="${tag}-wash"><stop offset="0" stop-color="${v('moon')}" stop-opacity="0.2"/><stop offset="1" stop-color="${v('moon')}" stop-opacity="0"/></radialGradient></defs>` +
            `<ellipse cx="${f(x)}" cy="150" rx="160" ry="100" fill="url(#${tag}-wash)" opacity="${f(moonlight)}"/>`,
          move: 'pulse',
          vars: { '--t': '11s', '--d': '-3s', '--low': '0.45' },
        },
      );
      skyParts.push(
        `<g class="scene-orb" opacity="${f(ramp(dark, 0.25, 0.7) * 0.5 + 0.5)}"><circle cx="${f(x)}" cy="${f(y)}" r="${r}" fill="${v('moon-shade')}"/>${shape} fill="${v('moon')}"/>` +
          `<clipPath id="${tag}-lit">${shape}/></clipPath><g clip-path="url(#${tag}-lit)" fill="${v('moon-shade')}" opacity="0.16"><circle cx="${f(x - 4.5)}" cy="${f(y - 3.5)}" r="3.6"/><circle cx="${f(x + 4)}" cy="${f(y + 2.5)}" r="2.6"/><circle cx="${f(x - 1.5)}" cy="${f(y + 6.5)}" r="1.9"/><circle cx="${f(x + 5.5)}" cy="${f(y - 6)}" r="1.5"/></g></g>`,
      );
    } else {
      skyParts.push(`${shape} fill="${v('cloud')}" opacity="${f(0.5 * (1 - glow * 0.4))}"/>`);
    }
  }

  // Northern (or southern) lights, on a rare winter night.
  if (stay('aurora', 0.035, daylight + 1.5, 22.5, 3) !== null && dark > 0.8 && (has('aurora') || inSeason(0.55, 0.05))) {
    seen.push('aurora');
    const r = roll('aurora bands');
    [0, 1, 2].forEach((i) => {
      const x = 60 + i * 110 + r() * 40;
      const lean = (r() - 0.5) * 50;
      const color = i % 2 ? blend(v('aurora'), 0.5, v('pop')) : v('aurora');
      bits.push({
        id: `aurora${i}`,
        over: 'sky',
        box: [x - 80, -10, 160, 150],
        body:
          `<defs><linearGradient id="${tag}-aurora${i}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity="0"/><stop offset="0.6" stop-color="${color}" stop-opacity="0.42"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient>` +
          `<filter id="${tag}-soft${i}" x="-30%" y="-10%" width="160%" height="120%"><feGaussianBlur stdDeviation="7"/></filter></defs>` +
          `<path d="M${f(x - 30)} 0C${f(x - 10 + lean)} 40 ${f(x - 40)} 80 ${f(x - 18 + lean)} 126H${f(x + 26 + lean)}C${f(x + 4)} 80 ${f(x + 36 + lean)} 40 ${f(x + 22)} 0Z" fill="url(#${tag}-aurora${i})" filter="url(#${tag}-soft${i})"/>`,
        move: 'pulse',
        vars: { '--t': `${f(5 + r() * 5)}s`, '--d': `${f(-r() * 8)}s` },
      });
    });
  }

  // Shooting stars: any dark night has the odd one, some nights have a few, and a meteor
  // shower's night has plenty. Only a picture that moves has them.
  const meteors = has('meteors') || !!shower(now);
  if (dark > 0.8) {
    const several = meteors || stay('meteor', 0.3, daylight + 1, 24, 4) !== null;
    if (several) seen.push('meteor');
    const r = roll('meteors');
    for (let i = 0; i < (meteors ? 3 : several ? 2 : 1); i++) {
      const x = 120 + r() * 200;
      const y = 14 + r() * 50;
      const time = meteors ? 9 + r() * 9 : several ? 22 + r() * 18 : 55 + r() * 40;
      bits.push({
        id: `meteor${i}`,
        over: 'sky',
        box: [x - 2, y - 14, 26, 16],
        body: `<path d="M${f(x)} ${f(y)}L${f(x + 22)} ${f(y - 12.2)}L${f(x + 22.4)} ${f(y - 11.2)}Z" fill="${v('star')}" opacity="0.8"/><circle cx="${f(x)}" cy="${f(y)}" r="1" fill="${v('star')}"/>`,
        move: 'streak',
        vars: { '--t': `${f(time)}s`, '--d': `${f(-r() * time)}s` },
        when: 'moving',
      });
    }
  }

  // Clouds: none, a few or several for the day. They cross the sky on the wind, over the moon
  // when it's in the way, and by day their shadows cross the hill beneath them.
  const cloudRoll = roll('clouds');
  const cover = cloudRoll();
  const cloudCount = has('clouds') ? 4 : has('clear') ? 0 : cover < 0.3 ? 0 : cover < 0.72 ? 2 : cover < 0.92 ? 3 : 5;
  const cloudColor = sun.up ? blend(v('dawn-low'), glow * 0.55, v('cloud')) : blend(v('night-low'), dark * 0.85, blend(v('dawn-low'), 0.55, v('cloud')));
  for (let i = 0; i < cloudCount; i++) {
    const shape = CLOUDS[Math.floor(cloudRoll() * CLOUDS.length)]!;
    const scale = 0.7 + cloudRoll() * 0.6;
    const x = cloudRoll() * 400 - 40;
    const y = 12 + cloudRoll() * 56;
    const w = shape.w * scale;
    const h = shape.h * scale;
    const vars = crossing(x, w, 260 + cloudRoll() * 160);
    bits.push({
      id: `cloud${i}`,
      over: 'sky',
      box: [x, y, w, h],
      body: `<path d="${shape.d}" transform="translate(${f(x)} ${f(y)}) scale(${f(scale)})" fill="${cloudColor}" opacity="${f((0.9 - i * 0.07) * (1 - dark * 0.45))}"/>`,
      move: 'cross',
      vars,
    });
    if (sun.up && sun.height > 0.1) {
      const low = 189 + (i % 3) * 9;
      bits.push({ id: `shade${i}`, over: 'land', box: [x, low - 6, w, 12], body: `<ellipse cx="${f(x + w / 2)}" cy="${low}" rx="${f(w / 2)}" ry="4.6" fill="${ink}" opacity="${f(0.13 * (1 - glow * 0.5))}"/>`, move: 'cross', vars });
    }
  }

  // A hot-air balloon, some fair days.
  const ballooning = stay('balloon', 0.16, 1, daylight - 1, 2.5);
  if (ballooning !== null && sun.up && (has('balloon') || !inSeason(0.72, 0.95))) {
    seen.push('balloon');
    const r = roll('balloon look');
    const x = 70 + ballooning * 200;
    const y = 52 - Math.sin(Math.PI * ballooning) * 18 + r() * 14;
    const colors = r() < 0.5 ? [v('gold'), v('cloud')] : [v('pop'), v('cloud')];
    bits.push({ id: 'balloon', over: 'sky', box: [x - 15, y - 25, 30, 38], body: place(x, y, balloon(colors[0]!, colors[1]!, ink), 0.9), move: 'bob', vars: { '--t': '6.5s' } });
  }

  // Birds, and in spring and autumn the geese going over.
  const flying = stay('birds', 0.5, 0, daylight, 1.5);
  if (flying !== null && (sun.up || glow > 0.3)) {
    const r = roll('birds look');
    const geese = has('geese') || (!has('birds') && (inSeason(0.5, 0.7) || inSeason(0.93, 0.05)) && r() < 0.6);
    const x = 60 + r() * 220;
    const y = 30 + r() * 34;
    seen.push(geese ? 'geese' : 'birds');
    const birdInk = dim(ink, 0.3);
    const body = geese
      ? [[0, 0], [13, 7], [-13, 7], [26, 15], [-26, 15], [39, 23]].map(([dx, dy]) => bird(x + dx!, y + dy!, birdInk)).join('')
      : [[0, 0], [12, -6], [21, 5]].map(([dx, dy]) => bird(x + dx!, y + dy!, birdInk, 0.85)).join('');
    bits.push({ id: 'birds', over: 'sky', box: [x - 36, y - 14, 86, 46], body, move: 'drift', vars: { '--t': '19s', '--dx': '2.6cqw', '--d': '0s' } });
  }

  // --- The land, from the far mountains forward. Lamplight is a glow that fades out from its lamp.
  land.push(`<defs><radialGradient id="${tag}-glow"><stop offset="0" stop-color="${lamp}" stop-opacity="0.5"/><stop offset="1" stop-color="${lamp}" stop-opacity="0"/></radialGradient></defs>`);
  const glowAt = (x: number, y: number, r: number, strength = 1) => `<circle cx="${f(x)}" cy="${f(y)}" r="${f(r)}" fill="url(#${tag}-glow)" opacity="${f(strength)}"/>`;
  const caps = snow || inSeason(0.7, 0.08);
  land.push(
    `<path d="${hill(RIDGE)}" fill="${ridge}"/>` +
      (caps
        ? `<clipPath id="${tag}-ridge"><path d="${hill(RIDGE)}"/></clipPath><path clip-path="url(#${tag}-ridge)" d="M74 78H114L108 93L103 90L98 95L93 90L88 94L83 90L80 93ZM246 58H292L285 79L280 75L274 81L268 75L262 80L256 75L251 79Z" fill="${blend(snowColor, 0.75, ridge)}"/>`
        : ''),
  );

  // Mist lying in the valleys, some mornings.
  const misty = stay('mist', 0.3, 23.2, 25.6, 2.4) !== null;
  const mist = (y: number, id: string) =>
    `<defs><linearGradient id="${tag}-${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${v('cloud')}" stop-opacity="0"/><stop offset="0.55" stop-color="${v('cloud')}" stop-opacity="0.42"/><stop offset="1" stop-color="${v('cloud')}" stop-opacity="0"/></linearGradient></defs>` +
    `<rect y="${y}" width="${WIDTH}" height="46" fill="url(#${tag}-${id})" opacity="${f(1 - dark * 0.5)}"/>`;
  if (misty) {
    seen.push('mist');
    bits.push({
      id: 'mist',
      over: 'land',
      box: [-40, 146, 440, 52],
      body:
        `<defs><linearGradient id="${tag}-mist3" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${v('cloud')}" stop-opacity="0"/><stop offset="0.5" stop-color="${v('cloud')}" stop-opacity="0.3"/><stop offset="1" stop-color="${v('cloud')}" stop-opacity="0"/></linearGradient></defs>` +
        `<rect x="-40" y="146" width="440" height="52" fill="url(#${tag}-mist3)" opacity="${f(1 - dark * 0.5)}"/>`,
      move: 'drift',
      vars: { '--t': '48s', '--dx': '8cqw', '--d': '0s' },
    });
  }
  if (misty) land.push(mist(84, 'mist1'));

  land.push(`<path d="${hill(FAR)}" fill="${far}"/>`);
  const farInk = blend(ink, 0.4, far);
  const farPines = [98, 105, 111, 119, 126, 134, 141, 228, 235, 241, 262, 269];
  land.push(
    `<g fill="${farInk}">${farPines.map((x, i) => `<path d="M${x} ${f(crest(FAR, x) - 7 - (i % 3) * 1.4)}L${x + 3.2} ${f(crest(FAR, x + 3.2) + 1)}H${x - 3.2}Z"/>`).join('')}</g>`,
  );
  // A neighbor's place across the valley, with a light on in the evening.
  const neighborLit = dark > 0.3 && clock < daylight + 5.5;
  land.push(
    place(
      250,
      crest(FAR, 250) + 3,
      `<rect x="-3.5" y="-4.5" width="7" height="4.5" fill="${farInk}"/><path d="M-4.8 -4.3L0 -8.4L4.8 -4.3Z" fill="${farInk}"/><rect x="-1" y="-3.4" width="1.9" height="1.9" fill="${neighborLit ? lamp : blend(skyLow, 0.4, farInk)}"/>`,
    ),
  );

  if (stay('sheep', 0.3, 1, daylight - 0.5, 6) !== null && sun.up && (has('sheep') || (!snow && inSeason(0, 0.5)))) {
    seen.push('sheep');
    const r = roll('sheep look');
    land.push([152, 166, 177, 196].map((x) => place(x + r() * 5, crest(FAR, x) + 7 + r() * 9, sheep(dim(v('snow'), 0.4), farInk), 0.85, r() < 0.5)).join(''));
  }
  const grazing = stay('deer', 0.25, daylight - 1.3, daylight + 1, 1.6) ?? stay('deer early', 0.2, 23.2, 25.2, 1.6);
  if (grazing !== null) {
    seen.push('deer');
    const r = roll('deer look');
    const x = 196 + r() * 22;
    land.push(place(x, crest(FAR, x) + 0.6, deer(blend(ink, 0.75, far), blend(snowColor, 0.7, far)), 0.8, r() < 0.5));
  }

  if (misty) land.push(mist(112, 'mist2'));

  // The middle hill, with a few small trees that keep the same seasons as the big ones, and the
  // hay baled on it at the end of summer.
  const middle = blend(near, 0.42, far);
  land.push(`<path d="${hill(MIDDLE)}" fill="${middle}"/>`);
  const small = (x: number, size: number) => {
    const y = crest(MIDDLE, x) + 1.5;
    return (
      `<path d="M${x} ${f(y)}V${f(y - 5 * size)}" stroke="${blend(ink, 0.7, middle)}" stroke-width="${f(0.9 * size)}" stroke-linecap="round"/>` +
      (leaves > 0.2 ? `<circle cx="${x}" cy="${f(y - 6.6 * size)}" r="${f(3.7 * size * (0.6 + 0.4 * leaves))}" fill="${blend(leaf, 0.75, middle)}"/>` : `<path d="M${x} ${f(y - 3.4 * size)}l${f(-2.2 * size)} ${f(-2.6 * size)}M${x} ${f(y - 3 * size)}l${f(2.2 * size)} ${f(-2.4 * size)}" stroke="${blend(ink, 0.7, middle)}" stroke-width="${f(0.7 * size)}" stroke-linecap="round"/>`)
    );
  };
  land.push(small(212, 1) + small(221, 1.25) + small(231, 0.9) + small(352, 1.1) + small(362, 0.85));
  if (!snow && inSeason(0.36, 0.5)) {
    const bale = (x: number, y: number) => `<rect x="${x}" y="${y}" width="5.4" height="3.8" rx="1.5" fill="${dim(blend(v('gold'), 0.8, middle), 0.5)}"/><ellipse cx="${x + 4.5}" cy="${y + 1.9}" rx="0.9" ry="1.9" fill="${dim(blend(rust, 0.4, v('gold')), 0.5)}"/>`;
    land.push(bale(252, 136) + bale(266, 140) + bale(243, 143) + bale(318, 134));
  }

  land.push(`<path d="${hill(NEAR)}" fill="${near}"/><path d="${PATH}" fill="${trail}"/>`);

  // Pines either side, swaying a little, and the cabin: its windows lit from dusk until bedtime,
  // and again before sunrise.
  const treeSnow = snow ? snowColor : null;
  for (const [i, [x, y, size]] of [[24, 171, 0.9], [38, 163, 0.68], [346, 174, 0.74]].entries()) {
    bits.push(rooted(`pine${i}`, [x! - 15 * size!, y! - 38 * size!, 30 * size!, 41 * size!], x!, y!, pine(x!, y!, size!, pineFill, ink, treeSnow), 0.55, 6.5));
  }

  const hour = now.getHours() + now.getMinutes() / 60;
  const bedtime = 22.4 + roll('bedtime')() * 1.6;
  const awake = hour >= 5.6 + roll('up')() ? hour < bedtime : false;
  const lampsOn = dark > 0 || (sun.up && !sky.early && glow > 0.8);
  const windowLit = lampsOn && awake;
  const festive = inSeason(0.72, 0.79) || has('lights');
  land.push(
    (dark > 0.3 ? glowAt(80, 151.5, 9) : '') +
      place(
        67,
        165,
        cabin({
          wall: ink,
          roof: blend(ink, 0.35 + 0.35 * dark, rust),
          door: blend(ink, 0.15 + 0.5 * dark, rust),
          pane: windowLit ? lamp : blend(skyTop, 0.5, ink),
          porch: dark > 0.3 ? lamp : null,
          snow: treeSnow,
          lights: festive && dark <= 0.2 ? [blend(ink, 0.5, v('gold'))] : null,
          box: !snow && inSeason(0.02, 0.5) ? [dim(v('bloom'), 0.5), dim(v('gold'), 0.5), dim(v('pop'), 0.5), dim(v('bloom'), 0.5)] : null,
          wreath: inSeason(0.7, 0.79) ? [pineFill, dim(v('gold'), 0.4)] : null,
          logs: inSeason(0.55, 0.98) ? blend(ink, 0.35 + 0.35 * dark, rust) : null,
        }),
      ),
  );

  // Firelight: it glows round the window, brightens the panes and falls on the grass outside,
  // and all of it flickers.
  if (windowLit) {
    const flame = blend(v('snow'), 0.3, lamp);
    bits.push({
      id: 'firelight',
      over: 'land',
      box: [34, 130, 54, 54],
      body:
        glowAt(60.5, 156, 13 + 9 * dark, 0.5 + 0.5 * dark) +
        `<ellipse cx="60" cy="170.5" rx="13" ry="3.4" fill="url(#${tag}-glow)" opacity="${f(0.9 * dark)}"/>` +
        `<rect x="56.4" y="152.4" width="3.7" height="3.2" rx="0.5" fill="${flame}" opacity="0.6"/><rect x="60.9" y="156.4" width="3.7" height="3.2" rx="0.5" fill="${flame}" opacity="0.45"/>`,
      move: 'glimmer',
      vars: { '--t': '7.4s', '--d': '0s' },
    });
  }
  // A string of lights along the roof at the turn of the year, twinkling by turns once it's dark.
  if (festive && dark > 0.2) {
    const colors = [lamp, v('pop'), v('snow')];
    for (const half of [0, 1]) {
      bits.push({
        id: `lights${half}`,
        over: 'land',
        box: [46, 129, 42, 22],
        body: [-16, -11.5, -7, -2.5, 2.5, 7, 11.5, 16]
          .map((x, i) => (i % 2 === half ? `<circle cx="${f(67 + x)}" cy="${f(165 - 17 - (19.5 - Math.abs(x)) * 0.872 + 2.6)}" r="0.95" fill="${colors[i % colors.length]}"/>` : ''))
          .join(''),
        move: 'pulse',
        vars: { '--t': '1.7s', '--d': half ? '-1.7s' : '0s', '--low': '0.3' },
      });
    }
  }

  // Smoke from the chimney whenever it's cold, and some evenings when it isn't: a still wisp, or
  // puffs that rise and drift off on the wind when the picture can move. At night a spark or two
  // goes up with it.
  const fireLit = cold || (windowLit && roll('fire')() < 0.3);
  if (has('smoke') || fireLit) {
    const smoke = blend(v('cloud'), clamp(0.8 - 0.4 * dark + 0.25 * moonlight), skyTop);
    bits.push({
      id: 'smoke',
      over: 'land',
      box: [64, 96, 26, 36],
      body: `<path d="M76.5 129c-4 -5 4 -8 0 -14c-3 -5 3 -8 1 -13" fill="none" stroke="${smoke}" stroke-width="2.6" stroke-linecap="round" opacity="0.8"/>`,
      when: 'still',
    });
    const PUFFS = 6;
    for (let i = 0; i < PUFFS; i++) {
      bits.push({
        id: `puff${i}`,
        over: 'land',
        box: [72.5, 124, 8, 8],
        body: `<circle cx="76.5" cy="128" r="2.8" fill="${smoke}"/>`,
        move: 'puff',
        vars: { '--t': '9.6s', '--d': `${f((-i * 9.6) / PUFFS)}s`, '--dx': `${f(2.4 + (i % 3) * 1.5)}cqw` },
        when: 'moving',
      });
    }
    if (windowLit && dark > 0.5) {
      const r = roll('sparks');
      for (let i = 0; i < 3; i++) {
        const time = 4.5 + r() * 3.5;
        bits.push({
          id: `spark${i}`,
          over: 'land',
          box: [74.5, 126, 4, 4],
          body: `<circle cx="76.5" cy="128" r="0.75" fill="${lamp}"/>`,
          move: 'spark',
          vars: { '--t': `${f(time)}s`, '--d': `${f(-r() * time)}s`, '--dx': `${f(1 + r() * 3.5)}cqw` },
          when: 'moving',
        });
      }
    }
  }

  // A fence and a washing line beside the cabin.
  land.push(
    `<g fill="none" stroke="${blend(ink, 0.8, near)}" stroke-linecap="round" opacity="0.8"><path d="M94 164.5L130 157.5M94 161.5L130 154.5" stroke-width="0.9"/><path d="M96 166V159.5M106 164V157.5M116 162V155.5M126 160V153.5" stroke-width="1.4"/></g>`,
  );
  if (stay('laundry', 0.22, 2, daylight - 2, 5) !== null && sun.up && (has('laundry') || (!snow && inSeason(0.1, 0.5)))) {
    seen.push('laundry');
    const cloths = [v('snow'), v('pop'), v('lamp'), v('snow')];
    land.push(`<path d="M83 148Q98 153 113 147M113 147V158" fill="none" stroke="${blend(ink, 0.8, near)}" stroke-width="0.7" stroke-linecap="round"/>`);
    cloths.forEach((color, i) => {
      const [x, y, w, h] = [86.5 + i * 6.2, 149.8 + Math.sin((i + 0.6) * 0.9) * 1.1, i % 2 ? 3.6 : 4.6, i % 2 ? 6 : 4.6];
      bits.push(rooted(`cloth${i}`, [x - 2, y - 1, w + 4, h + 3], x + w / 2, y, `<rect x="${f(x)}" y="${f(y)}" width="${w}" height="${h}" rx="0.5" fill="${color}"/>`, 6, 1.6));
    });
  }
  if ((inSeason(0.52, 0.61) && !snow) || has('pumpkins')) {
    const pumpkin = (x: number, y: number, r: number) => `<ellipse cx="${x}" cy="${f(y - r * 0.8)}" rx="${r}" ry="${f(r * 0.8)}" fill="${dim(v('gold'), 0.45)}"/><path d="M${x} ${f(y - r * 1.6)}v-1.2" stroke="${ink}" stroke-width="0.7" stroke-linecap="round"/>`;
    land.push(pumpkin(88, 167, 2.9) + pumpkin(92.5, 168.5, 2.1) + pumpkin(47, 167.5, 2.4));
  }

  // A bench, and the two trees beside it, swaying a little with whoever's in the branches.
  land.push(`<path d="M257 173.5H269M257 169H269M258.5 169V177M267.5 169V177" fill="none" stroke="${blend(ink, 0.85, near)}" stroke-width="1.3" stroke-linecap="round"/>`);
  if (stay('owl', 0.22, daylight + 0.8, 24, 5) !== null && dark > 0.5) seen.push('owl');
  const bloom = blossom ? dim(v('bloom'), 0.4) : null;
  bits.push(
    rooted(
      'tree0',
      [267, 127, 38, 52],
      286,
      176,
      tree(286, 176, 1, { ink, leaf, leaves, bloom, snow: treeSnow, fruit: inSeason(0.4, 0.52) ? dim(v('gold'), 0.5) : null }) + (seen.includes('owl') ? place(277.5, 147.5, owl(blend(ink, 0.5, rust), lamp), 0.95) : ''),
      1,
      5.6,
    ),
    rooted('tree1', [300, 138, 28, 38], 314, 174, tree(314, 174, 0.72, { ink, leaf: blend(v('gold'), golden * 0.35, leaf), leaves: clamp(leaves * 1.15), bloom, snow: treeSnow }), 1.2, 4.8),
  );

  // What's on the ground for the time of year.
  const groundRoll = rng('ground');
  const spots = [[204, 178], [222, 188], [240, 181], [98, 174], [112, 186], [30, 200], [256, 198], [330, 190], [206, 202], [124, 202], [306, 204], [232, 208], [58, 188], [344, 178], [18, 186], [272, 190], [214, 164], [128, 172]];
  if (!snow) {
    const flowers = inSeason(0.03, 0.45) ? (inSeason(0.06, 0.3) ? 14 : 7) : 0;
    const petals = [dim(v('bloom'), 0.5), dim(v('pop'), 0.5), dim(v('lamp'), 0.5)];
    land.push(spots.slice(0, flowers).map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="${f(1.6 + (i % 3) * 0.3)}" fill="${petals[i % 3]}"/>`).join(''));
    const tufts = inSeason(0.12, 0.6) ? 9 : inSeason(0.95, 0.12) ? 4 : 5;
    const blade = blend(lit('trail'), 0.45, near);
    spots.slice(-tufts).forEach(([x, y], i) => {
      const [footX, footY] = [x! + 6, y! + 4];
      const body = `<path d="M${footX} ${footY}q-1 -6 -4 -8M${footX} ${footY}q0 -7 1 -10M${footX} ${footY}q2 -5 5 -7" fill="none" stroke="${blade}" stroke-width="1.3" stroke-linecap="round"/>`;
      bits.push(rooted(`tuft${i}`, [footX - 7, footY - 12, 14, 13.5], footX, footY, body, 6, 3.3));
    });
    // Mushrooms in autumn, and the first flowers at the end of winter.
    if (inSeason(0.45, 0.69)) {
      const cap = dim(rust, 0.5);
      const stalk = dim(v('snow'), 0.5);
      land.push([[118, 196, 1], [123, 198, 0.75], [226, 200, 0.9]].map(([x, y, size]) => place(x!, y!, `<rect x="-0.6" y="-2.6" width="1.2" height="2.8" rx="0.5" fill="${stalk}"/><path d="M-2.6 -2.4a2.6 2.3 0 0 1 5.2 0Z" fill="${cap}"/>`, size)).join(''));
    }
    if (inSeason(0.88, 0.97)) {
      const drop = dim(v('bloom'), 0.5);
      land.push([[96, 174], [99, 176], [93.5, 176.5], [232, 188], [235, 190], [124, 184], [127, 186.5], [21, 190], [24, 192]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.05" fill="${drop}"/>`).join(''));
    }
    // Leaves under the trees as they come down.
    const fallen = Math.round(ramp(turn, 0.54, 0.64) * (1 - ramp(turn, 0.74, 0.8)) * 15);
    land.push(
      Array.from({ length: fallen }, () => {
        const x = 252 + groundRoll() * 86;
        const y = 174 + groundRoll() * 22;
        return `<ellipse cx="${f(x)}" cy="${f(y)}" rx="2.2" ry="1.2" transform="rotate(${f(groundRoll() * 180)} ${f(x)} ${f(y)})" fill="${dim(blend(v('gold'), groundRoll(), rust), 0.5)}"/>`;
      }).join(''),
    );
  }

  if (snow && (has('snowman') || rng(`snowman ${spell}`)() < 0.55)) land.push(place(112, crest(NEAR, 112) + 2.5, snowman(snowColor, blend(ink, 0.3, near), ink, pop, dim(v('gold'), 0.4)), 0.95));

  if (stay('rabbits', 0.25, 0, 3, 2.2) !== null && (has('rabbits') || (!snow && inSeason(0.95, 0.4)))) {
    seen.push('rabbits');
    const fur = dim(v('bloom'), 0.5);
    land.push(place(100, 199, rabbit(fur), 1) + place(113, 203, rabbit(fur), 0.9, true));
  }
  if (stay('cat', 0.3, 0, 24, 5) !== null) {
    seen.push('cat');
    const r = roll('cat look');
    land.push(place(95 + r() * 30, 170 + r() * 6, cat(dim(r() < 0.5 ? v('gold') : v('bloom'), 0.5)), 1, r() < 0.5));
  }
  if (stay('fox', 0.15, daylight - 0.3, 24, 2) !== null) {
    seen.push('fox');
    const r = roll('fox look');
    const x = 204 + r() * 30;
    land.push(place(x, crest(NEAR, x) + 1, fox(dim(rust, 0.45), snowColor, ink), 0.9, r() < 0.5));
  }

  // Someone camping out on a summer night.
  if (stay('tent', 0.14, daylight - 1, 24.5, 9) !== null && (has('tent') || (!snow && inSeason(0.15, 0.48)))) {
    seen.push('tent');
    const burning = dark > 0.1 && clock < daylight + 5;
    land.push(
      (burning ? glowAt(236, 184, 22) : '') +
        place(208, 186, `<path d="M0 0L9 -12L18 0Z" fill="${dim(blend(v('gold'), 0.3, v('snow')), 0.5)}"/><path d="M9 -12L6.2 0H11.8Z" fill="${blend(ink, 0.7, near)}"/>`) +
        `<path d="M233 187L239 185.4M233 185.4L239 187" fill="none" stroke="${ink}" stroke-width="1.1" stroke-linecap="round"/>`,
    );
    if (burning)
      bits.push({
        id: 'fire',
        over: 'land',
        box: [232, 177, 8, 9.4],
        body: `<path d="M236 186C233.2 184 234.2 181 236 178.2C238 181 238.8 184 236 186Z" fill="${v('gold')}"/><path d="M236 186C234.6 184.8 235.2 183.2 236 181.8C237 183.2 237.4 184.8 236 186Z" fill="${lamp}"/>`,
        move: 'flicker',
      });
  }

  // Someone out for an amble, further up the path as their walk goes on.
  const walking = stay('walker', 0.3, 0.5, daylight + 0.3, 1.2);
  if (walking !== null) {
    const r = roll('walker look');
    const up = r() < 0.6;
    const at = 0.12 + (up ? walking : 1 - walking) * 0.8;
    const [x, y] = along(WALK, at);
    const size = 1.2 - at * 0.5;
    const coat = dim([v('pop'), v('gold'), v('lamp')][Math.floor(r() * 3)]!, 0.4);
    const withDog = has('dog') || r() < 0.5;
    seen.push(withDog ? 'dog' : 'walker');
    land.push(
      (dark > 0.2 ? glowAt(x + (up ? -3.6 : 3.6) * size, y - 4.8 * size, 10 * size) : '') +
        (withDog ? place(x + (up ? -6.5 : 6.5) * size, y + 0.5, dog(dim(blend(v('gold'), 0.4, v('snow')), 0.5)), size, up) : '') +
        place(x, y, walker(ink, coat, dim(v('gold'), 0.5), dark > 0.2 ? lamp : null), size, up),
    );
  }

  // The nearest ground, darker, with grass standing up from it and leaning in the breeze.
  const reeds = snow ? blend(ink, 0.25, front) : blend(ink, 0.45, near);
  land.push(
    `<path d="M-20 212C10 200 44 198 74 206C90 210 100 218 108 240H-20Z M250 240C262 218 292 206 326 204C348 203 366 207 380 211V240Z" fill="${front}"/>`,
  );
  const clumps: [x: number, y: number, blades: string][] = [
    [14, 207, 'q-2 -9 -6 -13|q0 -11 2 -15|q3 -8 7 -10'],
    [52, 203, 'q-2 -8 -5 -11|q1 -9 3 -13'],
    [300, 209, 'q-2 -9 -6 -12|q0 -10 2 -14|q3 -7 6 -9'],
    [342, 206, 'q-1 -8 -4 -11|q2 -8 4 -11'],
  ];
  clumps.forEach(([x, y, blades], i) => {
    const body = `<path d="${blades.split('|').map((b) => `M${x} ${y}${b}`).join('')}" fill="none" stroke="${reeds}" stroke-width="1.4" stroke-linecap="round"/>`;
    bits.push(rooted(`reeds${i}`, [x - 9, y - 17, 18, 18.5], x, y, body, 4.5, 3.8));
  });

  // --- In front of everything: what falls, floats and flies close by.
  if (snowing) {
    seen.push('snowfall');
    const r = roll('flakes');
    for (let i = 0; i < 22; i++) {
      const x = r() * WIDTH;
      const y = r() * HEIGHT;
      const size = 1 + r() * 1.1;
      const time = 9 + r() * 8;
      bits.push({
        id: `flake${i}`,
        over: 'land',
        box: [x - 2.5, y - 2.5, 5, 5],
        body: `<circle cx="${f(x)}" cy="${f(y)}" r="${f(size)}" fill="${v('snow')}" opacity="${f(0.9 - dark * 0.3)}"/>`,
        move: 'fall',
        vars: { '--t': `${f(time)}s`, '--y': f((y / HEIGHT) * 100), '--dx': `${f((r() - 0.15) * 8)}cqw`, '--d': `${f((-(y / HEIGHT + 0.04) / 1.08) * time)}s` },
      });
    }
  }
  if (!snow && leaves > 0.05 && leaves < 0.97 && inSeason(0.5, 0.75)) {
    const r = roll('falling');
    for (let i = 0; i < 8; i++) {
      const x = 256 + r() * 76;
      const y = 126 + r() * 44;
      bits.push({
        id: `leaf${i}`,
        over: 'land',
        box: [x - 4, y - 4, 8, 8],
        body: `<ellipse cx="${f(x)}" cy="${f(y)}" rx="3.2" ry="1.8" transform="rotate(${f(r() * 180)} ${f(x)} ${f(y)})" fill="${dim(blend(v('gold'), r(), rust), 0.45)}"/>`,
        move: 'leaf',
        vars: { '--t': `${f(6 + r() * 6)}s`, '--d': `${f(-r() * 12)}s`, '--dx': `${f((r() - 0.3) * 6)}cqw`, '--dy': `${f(5 + r() * 6)}cqh`, '--spin': `${f((r() - 0.5) * 500)}deg` },
      });
    }
  }
  if (stay('fireflies', 0.6, daylight + 0.2, daylight + 4.7, 4.5) !== null && dark > 0.3 && (has('fireflies') || (!snow && inSeason(0.17, 0.42)))) {
    seen.push('fireflies');
    const r = roll('fireflies look');
    for (let i = 0; i < 10; i++) {
      const x = 16 + r() * 328;
      const y = 142 + r() * 62;
      bits.push({
        id: `firefly${i}`,
        over: 'land',
        box: [x - 4, y - 4, 8, 8],
        body: `<circle cx="${f(x)}" cy="${f(y)}" r="3.2" fill="${lamp}" opacity="0.22"/><circle cx="${f(x)}" cy="${f(y)}" r="1.1" fill="${lamp}"/>`,
        move: 'firefly',
        vars: { '--t': `${f(3 + r() * 4)}s`, '--d': `${f(-r() * 7)}s`, '--dx': `${f((r() - 0.5) * 5)}cqw`, '--dy': `${f((r() - 0.5) * 6)}cqh` },
      });
    }
  }
  if (stay('butterflies', 0.35, 1.5, daylight - 1.5, 3) !== null && sun.up && (has('butterflies') || (!snow && inSeason(0.03, 0.45)))) {
    seen.push('butterflies');
    const r = roll('butterflies look');
    [v('pop'), v('lamp'), v('bloom')].forEach((wing, i) => {
      const x = 190 + r() * 120;
      const y = 150 + r() * 40;
      bits.push({
        id: `butterfly${i}`,
        over: 'land',
        box: [x - 4, y - 4, 8, 8],
        body: `<ellipse cx="${f(x - 1.5)}" cy="${f(y - 0.4)}" rx="1.7" ry="2.3" transform="rotate(-24 ${f(x - 1.5)} ${f(y - 0.4)})" fill="${wing}"/><ellipse cx="${f(x + 1.5)}" cy="${f(y - 0.4)}" rx="1.7" ry="2.3" transform="rotate(24 ${f(x + 1.5)} ${f(y - 0.4)})" fill="${wing}"/><path d="M${f(x)} ${f(y - 1.8)}V${f(y + 1.6)}" stroke="${ink}" stroke-width="0.6" stroke-linecap="round"/>`,
        move: 'flutter',
        vars: { '--t': `${f(7 + r() * 5)}s`, '--d': `${f(-r() * 10)}s` },
      });
    });
  }
  // A kite on a breezy afternoon, flown from the top of the hill.
  if (stay('kite', 0.18, daylight * 0.4, daylight - 0.5, 2) !== null && sun.up && (has('kite') || (!snow && inSeason(0, 0.62)))) {
    seen.push('kite');
    const r = roll('kite look');
    const x = 176 + r() * 40;
    const y = 58 + r() * 26;
    const [holdX, holdY] = [150, crest(NEAR, 150) + 1];
    const colors = r() < 0.5 ? [v('pop'), v('lamp')] : [v('gold'), v('snow')];
    const box: Bit['box'] = [holdX - 6, y - 14, x - holdX + 20, holdY - y + 18];
    land.push(place(holdX - 1.5, holdY + 1, walker(ink, colors[0]!, colors[1]!), 0.62));
    bits.push({
      id: 'kite',
      over: 'land',
      box,
      body:
        `<path d="M${f(holdX)} ${f(holdY)}Q${f((holdX + x) / 2 + 8)} ${f((holdY + y) / 2 + 14)} ${f(x)} ${f(y + 7)}" fill="none" stroke="${ink}" stroke-width="0.5" opacity="0.6"/>` +
        `<path d="M${f(x)} ${f(y - 9)}L${f(x + 5.5)} ${f(y)}L${f(x)} ${f(y + 7)}Z" fill="${colors[0]}"/><path d="M${f(x)} ${f(y - 9)}L${f(x - 5.5)} ${f(y)}L${f(x)} ${f(y + 7)}Z" fill="${colors[1]}"/>` +
        `<path d="M${f(x)} ${f(y + 7)}q-3 3 0 6t0 6" fill="none" stroke="${colors[0]}" stroke-width="0.8" stroke-linecap="round"/>`,
      move: 'sway',
      vars: { '--ox': `${f(((holdX - box[0]) / box[2]) * 100)}%`, '--oy': `${f(((holdY - box[1]) / box[3]) * 100)}%`, '--t': '20s' },
    });
  }

  return { sky: skyParts.join(''), land: land.join(''), bits, seen };
}
