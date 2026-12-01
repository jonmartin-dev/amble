// What smart add shows while the model reads what was typed: a light sweeping across the words until
// the first card comes, then a card waiting at the end of the list for the next one, and Material's
// loading shape in the send button throughout.
import { motion } from 'motion/react';
import { useEffect, useRef } from 'react';
import { expressive } from '../lib/motion.ts';
import { reduced } from '../lib/motion-settings.ts';

// Two Material 3 Expressive organic silhouettes (soft 8-lobe burst and rounded diamond/pill)
// crossfading and breathing on GPU-composited transform + opacity only — no main-thread clipPath morph.
const BURST_PATH = (() => {
  const n = 48;
  const pts = Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2;
    const r = (46 * (1 + 0.1 * Math.cos(8 * a))) / 1.1;
    return `${(50 + r * Math.cos(a)).toFixed(1)},${(50 + r * Math.sin(a)).toFixed(1)}`;
  });
  return `M${pts[0]}L${pts.slice(1).join('L')}Z`;
})();
const COOKIE_PATH = (() => {
  const n = 48;
  const pts = Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2;
    const r = (46 * (1 + 0.12 * Math.cos(4 * a))) / 1.12;
    return `${(50 + r * Math.cos(a)).toFixed(1)},${(50 + r * Math.sin(a)).toFixed(1)}`;
  });
  return `M${pts[0]}L${pts.slice(1).join('L')}Z`;
})();

/**
 * Material's loading indicator: soft organic shapes turning and breathing together using purely
 * composited transform and opacity animations so smart add never blocks the main thread.
 */
export function LoadingShape({ className = '', tone }: { className?: string; tone: string }) {
  const burst = useRef<SVGSVGElement>(null);
  const cookie = useRef<SVGSVGElement>(null);
  useEffect(() => {
    if (!burst.current || !cookie.current || reduced()) return;
    const ease = 'cubic-bezier(0.4, 0, 0.2, 1)';
    const moves = [
      burst.current.animate(
        [
          { transform: 'rotate(0deg) scale(1)', opacity: 1 },
          { transform: 'rotate(180deg) scale(0.84)', opacity: 0.25 },
          { transform: 'rotate(360deg) scale(1)', opacity: 1 },
        ],
        { duration: 2800, iterations: Infinity, easing: ease },
      ),
      cookie.current.animate(
        [
          { transform: 'rotate(45deg) scale(0.84)', opacity: 0.25 },
          { transform: 'rotate(225deg) scale(1)', opacity: 1 },
          { transform: 'rotate(405deg) scale(0.84)', opacity: 0.25 },
        ],
        { duration: 2800, iterations: Infinity, easing: ease },
      ),
    ];
    return () => moves.forEach((a) => a.cancel());
  }, []);
  const fill = tone.replace(/\bbg-/g, 'text-');
  return (
    <span aria-hidden className={`relative block ${className}`}>
      <svg ref={burst} viewBox="0 0 100 100" className={`absolute inset-0 size-full fill-current ${fill}`}>
        <path d={BURST_PATH} />
      </svg>
      <svg ref={cookie} viewBox="0 0 100 100" className={`absolute inset-0 size-full fill-current opacity-0 ${fill}`}>
        <path d={COOKIE_PATH} />
      </svg>
    </span>
  );
}

/**
 * The words with a light sweeping across them while the model reads. The light is a band that slides
 * over the words holding its own copy of them in the highlight color, which slides back the other
 * way at the same pace so the copy stays on the words. Both moves are transforms, so the phone runs
 * them on its own however busy the page is. `lines` is the text's own padding and type, given to
 * both copies so they line up.
 */
export function ShimmerText({ text, className, lines }: { text: string; className: string; lines: string }) {
  const band = useRef<HTMLDivElement>(null);
  const copy = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!band.current || !copy.current || reduced()) return;
    const timing = { duration: 1800, iterations: Infinity, easing: 'linear' };
    // The band is 2/5 of the width: it starts just off the left edge and ends just off the right,
    // and the copy, the full width, moves the same distance back.
    const moves = [
      band.current.animate({ transform: ['translateX(-100%)', 'translateX(250%)'] }, timing),
      copy.current.animate({ transform: ['translateX(40%)', 'translateX(-100%)'] }, timing),
    ];
    return () => moves.forEach((a) => a.cancel());
  }, []);
  return (
    <div aria-hidden className={className}>
      <p className={`${lines} text-on-surface-variant`}>{text}</p>
      <div
        ref={band}
        className="absolute inset-y-0 left-0 w-2/5 overflow-hidden"
        style={{ maskImage: 'linear-gradient(90deg, transparent, #000 50%, transparent)' }}
      >
        <p ref={copy} className={`${lines} w-[250%] text-primary`}>
          {text}
        </p>
      </div>
    </div>
  );
}

/** A card waiting at the end of the list while the model writes the next, a light sweeping over it. */
export function WaitingCard() {
  return (
    <motion.li
      layout
      aria-label="Reading the rest"
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.15 } }}
      transition={{ ...expressive.defaultSpatial, layout: expressive.fastSpatial }}
      className="rounded-3xl"
    >
      <div className="waiting-card flex items-start gap-3 rounded-3xl bg-surface-high p-3">
        <span className="size-9 shrink-0 rounded-full bg-secondary-container" />
        <span className="flex min-w-0 flex-1 flex-col gap-2 pt-1">
          <span className="h-3.5 w-3/5 rounded-full bg-on-surface/10" />
          <span className="h-2.5 w-1/3 rounded-full bg-on-surface/8" />
        </span>
        <span className="size-6 shrink-0 rounded-md bg-on-surface/8" />
      </div>
    </motion.li>
  );
}
