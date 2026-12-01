import type { DayFill } from './api.ts';

/** How much a usual weekday has for chores, errands and life admin, as the first screens ask it: the minutes capacity starts at. */
export const START_CHOICES = [
  { value: 45, label: 'Under an hour' },
  { value: 60, label: 'About an hour' },
  { value: 120, label: 'About two hours' },
  { value: 180, label: 'Three hours or more' },
];

export const FILL_CHOICES: { value: DayFill; label: string; note: string }[] = [
  { value: 'roomy', label: 'Room to breathe', note: 'Plans leave a good part of the day free' },
  { value: 'balanced', label: 'Balanced', note: 'Plans leave some time for surprises' },
  { value: 'packed', label: 'Packed', note: 'Plans use all the time you have' },
];
