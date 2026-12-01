import type { Briefing as BriefingData } from './api.ts';

const SHOWN_KEY = 'almanac.briefingShown';

/** Event dispatched by the floating toolbar's + button while viewing a list page. */
export const ADD_TO_LIST = 'amble:add-to-list';

/** Remembers on this device that today's briefing came up, so it opens by itself only once. */
export function briefingShown(date: string) {
  try {
    return sessionStorage.getItem(SHOWN_KEY) === date;
  } catch {
    return false;
  }
}

/** Whether the briefing opens by itself: today's, not seen on any device, and not shown here yet. */
export function briefingDue(b: BriefingData | undefined) {
  return !!b && !b.seen && !briefingShown(b.date);
}

export function rememberShown(date: string) {
  try {
    sessionStorage.setItem(SHOWN_KEY, date);
  } catch {
    // Without storage it may come up again this session; harmless.
  }
}
