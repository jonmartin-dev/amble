// A hybrid logical clock: wall-clock milliseconds, a counter for changes in the same millisecond
// (or when another device's clock is ahead), and which device it was. Readings compare as plain
// strings, and every reading is later than any this device has made or seen.

const MS_WIDTH = 9;
const COUNTER_WIDTH = 4;
export const SITE_LENGTH = 8;
/** Largest millisecond value that fits in MS_WIDTH base-36 digits without breaking string order. */
export const MAX_MS = 36 ** MS_WIDTH - 1;
/** Incoming readings further ahead of wall time than this are left out, so one device's wrong date can't poison sync. */
export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;
export const HLC_RE = /^[0-9a-z]{9}\.[0-9a-z]{4}\.[0-9a-z]{8}$/;

export function isValidHlc(hlc: string): boolean {
  return HLC_RE.test(hlc);
}

export function newSite(): string {
  let site = '';
  const bytes = crypto.getRandomValues(new Uint8Array(SITE_LENGTH));
  for (const b of bytes) site += (b % 36).toString(36);
  return site;
}

export const formatHlc = (ms: number, counter = 0, site = '00000000') =>
  `${ms.toString(36).padStart(MS_WIDTH, '0')}.${counter.toString(36).padStart(COUNTER_WIDTH, '0')}.${site}`;

const format = formatHlc;

export function parse(hlc: string) {
  const [ms, counter, site] = hlc.split('.');
  return { ms: parseInt(ms!, 36), counter: parseInt(counter!, 36), site: site! };
}

export const siteOf = (hlc: string) => hlc.slice(-SITE_LENGTH);

export class Clock {
  private ms = 0;
  private counter = 0;
  readonly site: string;
  private readonly now: () => number;

  constructor(site: string, now: () => number = () => Date.now()) {
    this.site = site;
    this.now = now;
  }

  /**
   * Furthest future timestamp accepted from another device. By the wall time alone: by the latest
   * reading too, each device would pass on a little more than the last, and a far-ahead one get around.
   */
  maxAcceptableMs(): number {
    return Math.min(MAX_MS, Math.max(0, this.now()) + MAX_FUTURE_SKEW_MS);
  }

  /** Starts over from a reading (or the wall time), for a clock that ran far ahead with the device's date. */
  restart(from: string | null) {
    this.ms = 0;
    this.counter = 0;
    this.after(from);
  }

  /** A new reading, later than every one before it: now, or for a change made earlier, then. */
  tick(at = this.now()): string {
    const wall = Math.min(MAX_MS, Math.max(0, at));
    if (wall > this.ms) {
      this.ms = wall;
      this.counter = 0;
    } else this.counter++;
    return format(this.ms, this.counter, this.site);
  }

  /** Moves the clock past a reading from another device, ignoring malformed or far-future ones. */
  see(hlc: string | null | undefined) {
    if (hlc && isValidHlc(hlc) && parse(hlc).ms <= this.maxAcceptableMs()) this.after(hlc);
  }

  /** Moves the clock past a reading this device goes by already, however far it is from this device's date. */
  after(hlc: string | null) {
    if (!hlc) return;
    const { ms, counter } = parse(hlc);
    if (ms > this.ms || (ms === this.ms && counter > this.counter)) {
      this.ms = ms;
      this.counter = counter;
    }
  }
}
