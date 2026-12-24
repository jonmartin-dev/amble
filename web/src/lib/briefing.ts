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

/** Whether the briefing opens by itself: today's, not seen, not shown yet, and there is something to brief on. */
export function briefingDue(b: BriefingData | undefined) {
  if (!b || b.seen || briefingShown(b.date)) return false;
  return b.load.tasks > 0 || b.carriedOver.length > 0 || b.handedOver.length > 0 || b.suggestions.length > 0 || b.events.length > 0;
}

/**
 * The day's briefing has had its chance to open by itself: it did, or the person is already using
 * Today. From then on it waits to be opened, so adding a task to an empty day (or one arriving by
 * sync) doesn't swap the page under someone's finger.
 */
export function rememberShown(date: string) {
  if (briefingShown(date)) return;
  try {
    sessionStorage.setItem(SHOWN_KEY, date);
  } catch {
    // Without storage it may come up again this session; harmless.
  }
}
