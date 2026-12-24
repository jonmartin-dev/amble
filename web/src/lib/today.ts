// The planning day, for screens that stay on: a tablet on the kitchen wall turns over at 4am with
// everyone else, without anyone touching it.
import { useSyncExternalStore } from 'react';
import { todayIso, untilNextDay } from './dates.ts';

let day = todayIso();
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function check() {
  clearTimeout(timer);
  if (listeners.size === 0) return;
  // One timer for the day. A phone that sleeps through it is caught when Amble comes back.
  timer = setTimeout(check, untilNextDay() + 1000);
  const now = todayIso();
  if (now === day) return;
  day = now;
  for (const l of listeners) l();
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) document.addEventListener('visibilitychange', check);
  listeners.add(listener);
  check();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) document.removeEventListener('visibilitychange', check);
  };
}

export function useToday() {
  return useSyncExternalStore(subscribe, () => day);
}
