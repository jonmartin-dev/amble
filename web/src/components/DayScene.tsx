import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { dayLine, factsNow, loadFacts } from '../lib/almanac.ts';
import { useMotion } from '../lib/motion-settings.ts';
import { useGroups, useTasks } from '../lib/queries.ts';
import { HEIGHT, view, WIDTH, type Bit, type View } from '../lib/scene.ts';
import { SectionToggle } from './ui.tsx';

/** The moment, kept current: every few minutes, and whenever the app comes back to the front. */
function useNow(every = 5 * 60_000) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = () => setNow(new Date());
    const back = () => {
      if (document.visibilityState === 'visible') tick();
    };
    const timer = setInterval(tick, every);
    document.addEventListener('visibilitychange', back);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', back);
    };
  }, [every]);
  return now;
}

/** The lines the view can end on, once they're here: they're a file of their own (lib/facts). */
export function useFacts() {
  const [facts, setFacts] = useState(factsNow);
  useEffect(() => {
    if (facts) return;
    let wanted = true;
    void loadFacts().then((got) => wanted && setFacts(got));
    return () => {
      wanted = false;
    };
  }, [facts]);
  return facts;
}

/**
 * The view as it is now, and the line that goes under it. Both change as the day goes on. The line
 * is empty for the moment it takes the lines to arrive, if they haven't yet.
 */
export function useDayView(): { made: View; line: string } {
  const now = useNow();
  const facts = useFacts();
  // useId's colons would end a url(#...) early.
  const tag = `v${useId().replace(/[^a-z0-9]/gi, '')}`;
  return useMemo(() => {
    const made = view(now, { tag });
    return { made, line: facts ? dayLine(now, facts, { seen: made.seen }) : '' };
  }, [now, tag, facts]);
}

// Every moving piece wakes the screen for each frame it draws, for as long as it moves. Someone who
// leaves the app open on this page has long stopped looking, so it settles after a while, just where
// it is, and stirs again when they touch the screen or come back.
const STIRS_MS = 30_000;

function useStirring(moving: boolean) {
  const [stirring, setStirring] = useState(true);
  useEffect(() => {
    if (!moving) return;
    let timer: ReturnType<typeof setTimeout>;
    const stir = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      setStirring(true);
      timer = setTimeout(() => setStirring(false), STIRS_MS);
    };
    stir();
    window.addEventListener('pointerdown', stir, { passive: true });
    window.addEventListener('scroll', stir, { passive: true });
    document.addEventListener('visibilitychange', stir);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerdown', stir);
      window.removeEventListener('scroll', stir);
      document.removeEventListener('visibilitychange', stir);
    };
  }, [moving]);
  return stirring;
}

const share = (n: number, of: number) => `${(n / of) * 100}%`;

const TWINKLE_BUCKETS = [
  { '--t': '13s', '--d': '-2s', '--low': '0.22' },
  { '--t': '17s', '--d': '-7s', '--low': '0.35' },
  { '--t': '21s', '--d': '-12s', '--low': '0.48' },
  { '--t': '25s', '--d': '-18s', '--low': '0.62' },
];
const SNOW_BUCKETS = [
  { '--t': '11s', '--d': '-2s', '--dx': '3cqw' },
  { '--t': '14s', '--d': '-6s', '--dx': '-2cqw' },
  { '--t': '17s', '--d': '-10s', '--dx': '5cqw' },
];
const FIREFLY_BUCKETS = [
  { '--t': '4.5s', '--d': '-0.8s', '--dx': '2.4cqw', '--dy': '-2.8cqh' },
  { '--t': '5.8s', '--d': '-2.6s', '--dx': '-2.2cqw', '--dy': '2.4cqh' },
  { '--t': '6.7s', '--d': '-4.4s', '--dx': '1.8cqw', '--dy': '2.6cqh' },
];
const LEAF_BUCKETS = [
  { '--t': '8.5s', '--d': '-1.5s', '--dx': '3.5cqw', '--dy': '8cqh', '--spin': '160deg' },
  { '--t': '11s', '--d': '-6s', '--dx': '-2.5cqw', '--dy': '9.5cqh', '--spin': '-190deg' },
];

/**
 * Combines high-count particle bits (stars, snow, fireflies, falling leaves) into a handful of
 * composite SVG layers so the compositor animates ~10-14 layers instead of 50+ per scene.
 */
function batchBits(bits: Bit[]): Bit[] {
  const out: Bit[] = [];
  const twinkles: Bit[] = [];
  const flakes: Bit[] = [];
  const fireflies: Bit[] = [];
  const leaves: Bit[] = [];
  for (const b of bits) {
    if (b.move === 'twinkle' && b.over === 'sky') twinkles.push(b);
    else if (b.move === 'fall' && b.over === 'land') flakes.push(b);
    else if (b.move === 'firefly' && b.over === 'land') fireflies.push(b);
    else if (b.move === 'leaf' && b.over === 'land') leaves.push(b);
    else out.push(b);
  }
  if (twinkles.length) {
    const groups = TWINKLE_BUCKETS.map(() => [] as string[]);
    twinkles.forEach((b, i) => groups[i % groups.length]!.push(b.body));
    groups.forEach((parts, i) => {
      if (parts.length) out.push({ id: `twinkle-batch-${i}`, over: 'sky', box: [0, 0, WIDTH, 128], body: parts.join(''), move: 'twinkle', vars: TWINKLE_BUCKETS[i] });
    });
  }
  if (flakes.length) {
    const groups = SNOW_BUCKETS.map(() => [] as string[]);
    flakes.forEach((b, i) => groups[i % groups.length]!.push(b.body));
    groups.forEach((parts, i) => {
      if (!parts.length) return;
      const body = parts.join('');
      // Two stacked copies wrap seamlessly across the scene height with a single linear transform.
      out.push({
        id: `snow-batch-${i}`,
        over: 'land',
        box: [0, 0, WIDTH, HEIGHT],
        body: `${body}<g transform="translate(0 ${-HEIGHT})">${body}</g>`,
        move: 'fall',
        vars: SNOW_BUCKETS[i],
      });
    });
  }
  if (fireflies.length) {
    const groups = FIREFLY_BUCKETS.map(() => [] as string[]);
    fireflies.forEach((b, i) => groups[i % groups.length]!.push(b.body));
    groups.forEach((parts, i) => {
      if (parts.length) out.push({ id: `firefly-batch-${i}`, over: 'land', box: [0, 130, WIDTH, 90], body: parts.join(''), move: 'firefly', vars: FIREFLY_BUCKETS[i] });
    });
  }
  if (leaves.length) {
    const groups = LEAF_BUCKETS.map(() => [] as string[]);
    leaves.forEach((b, i) => groups[i % groups.length]!.push(b.body));
    groups.forEach((parts, i) => {
      if (parts.length) out.push({ id: `leaf-batch-${i}`, over: 'land', box: [240, 110, 110, 80], body: parts.join(''), move: 'leaf', vars: LEAF_BUCKETS[i] });
    });
  }
  return out;
}

// The markup is the app's own drawing (lib/scene.ts), built from numbers and theme colors and
// nothing anyone typed, so it goes in as it is.
function Piece({ bit }: { bit: Bit }) {
  const [x, y, width, height] = bit.box;
  return (
    <svg
      className="scene-bit"
      data-move={bit.move}
      data-when={bit.when}
      viewBox={bit.box.join(' ')}
      overflow={bit.move === 'fall' ? 'visible' : undefined}
      style={{ left: share(x, WIDTH), top: share(y, HEIGHT), width: share(width, WIDTH), height: share(height, HEIGHT), ...bit.vars } as CSSProperties}
      dangerouslySetInnerHTML={{ __html: bit.body }}
    />
  );
}

/**
 * The view Today shows once the day's done. It's a picture and nothing else, so screen readers
 * pass over it. `arrive` is for the moment the last thing gets ticked off: the sun or moon comes
 * up into place once.
 */
export function DayScene({ made, arrive = false, className = '' }: { made: View; arrive?: boolean; className?: string }) {
  const moving = useMotion().scene;
  const stirring = useStirring(moving);
  const rootRef = useRef<HTMLDivElement>(null);
  const [onScreen, setOnScreen] = useState(true);
  const [tabVisible, setTabVisible] = useState(() => (typeof document === 'undefined' ? true : !document.hidden));
  const [arriving, setArriving] = useState(arrive);
  useEffect(() => {
    if (!arriving) return;
    // Long enough for the rise to finish. After that a redrawn sun shouldn't come up again.
    const done = setTimeout(() => setArriving(false), 2200);
    return () => clearTimeout(done);
  }, [arriving]);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(([entry]) => setOnScreen(!!entry?.isIntersecting), { threshold: 0 });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    const onVis = () => setTabVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);
  const bits = useMemo(() => batchBits(made.bits), [made.bits]);
  const paused = !onScreen || !tabVisible || !stirring;
  const frame = `0 0 ${WIDTH} ${HEIGHT}`;
  return (
    <div
      ref={rootRef}
      className={`scene w-full ${arriving ? 'scene-arrive' : ''} ${className}`}
      data-moving={moving ? '' : undefined}
      data-paused={paused ? '' : undefined}
      aria-hidden
    >
      <svg className="scene-layer" viewBox={frame} dangerouslySetInnerHTML={{ __html: made.sky }} />
      {bits.filter((b) => b.over === 'sky').map((b) => <Piece key={b.id} bit={b} />)}
      <svg className="scene-layer" viewBox={frame} dangerouslySetInnerHTML={{ __html: made.land }} />
      {bits.filter((b) => b.over === 'land').map((b) => <Piece key={b.id} bit={b} />)}
    </div>
  );
}

/**
 * A day with nothing left on it, whether it all got done or nothing was planned: the view from
 * today, a word for it, and one small true thing to end on. Nothing here asks for anything. The
 * finished things are a tap away for anyone who wants to look, or to untick one.
 */
export function DayEnd({ finished, arrive, open, onToggle }: { finished: number; arrive: boolean; open: boolean; onToggle: () => void }) {
  const { made, line } = useDayView();
  // Before there's anything in Amble at all, where to start says more than a fact does.
  const { data: any } = useTasks({ status: 'all', limit: '1' });
  const { data: groups } = useGroups();
  const unused = any?.length === 0 && groups?.every((g) => g.open === 0);
  return (
    <>
      <DayScene made={made} arrive={arrive} className="max-w-lg" />
      <p className="display mt-6 text-[1.625rem] leading-tight font-medium">{finished ? 'Done for today' : 'A clear day'}</p>
      {/* A line's height is kept for it, for the moment before the lines arrive. */}
      <p className="mt-1.5 min-h-6 max-w-88 text-on-surface-variant">{unused ? 'Tap the plus to add a task or start a list.' : line}</p>
      {finished > 0 && (
        <SectionToggle open={open} onToggle={onToggle} className="mt-4 mb-4 justify-center">
          {finished} finished
        </SectionToggle>
      )}
    </>
  );
}
