import { useEffect, useId, useMemo, useState, type CSSProperties } from 'react';
import { dayLine, factsNow, loadFacts } from '../lib/almanac.ts';
import { useMotion } from '../lib/motion-settings.ts';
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

const share = (n: number, of: number) => `${(n / of) * 100}%`;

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
  const [arriving, setArriving] = useState(arrive);
  useEffect(() => {
    if (!arriving) return;
    // Long enough for the rise to finish. After that a redrawn sun shouldn't come up again.
    const done = setTimeout(() => setArriving(false), 2200);
    return () => clearTimeout(done);
  }, [arriving]);
  const frame = `0 0 ${WIDTH} ${HEIGHT}`;
  return (
    <div className={`scene w-full ${arriving ? 'scene-arrive' : ''} ${className}`} data-moving={moving ? '' : undefined} aria-hidden>
      <svg className="scene-layer" viewBox={frame} dangerouslySetInnerHTML={{ __html: made.sky }} />
      {made.bits.filter((b) => b.over === 'sky').map((b) => <Piece key={b.id} bit={b} />)}
      <svg className="scene-layer" viewBox={frame} dangerouslySetInnerHTML={{ __html: made.land }} />
      {made.bits.filter((b) => b.over === 'land').map((b) => <Piece key={b.id} bit={b} />)}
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
  return (
    <>
      <DayScene made={made} arrive={arrive} className="max-w-lg" />
      <p className="display mt-6 text-[1.625rem] leading-tight font-medium">{finished ? 'Done for today' : 'A clear day'}</p>
      {/* A line's height is kept for it, for the moment before the lines arrive. */}
      <p className="mt-1.5 min-h-6 max-w-88 text-on-surface-variant">{line}</p>
      {finished > 0 && (
        <SectionToggle open={open} onToggle={onToggle} className="mt-4 mb-4 justify-center">
          {finished} finished
        </SectionToggle>
      )}
    </>
  );
}
