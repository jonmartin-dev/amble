export type LoadLevel = 'light' | 'moderate' | 'full' | 'over';

/** How full a day looks from planned task minutes against capacity and the person's fullness threshold. */
export function loadLevel(minutes: number, capacity: number, fullAt: number): LoadLevel {
  if (capacity === 0) return minutes > 0 ? 'over' : 'light';
  const ratio = minutes / capacity;
  if (ratio < 0.5) return 'light';
  if (ratio < fullAt) return 'moderate';
  if (ratio <= 1) return 'full';
  return 'over';
}
