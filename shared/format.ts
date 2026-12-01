// Small plain-text and list-corner helpers shared across server, app, and site.

/** "1st", "2nd", "3rd", "4th" — and "last" for -1 in monthly repeat rules. */
export function ordinal(n: number) {
  if (n === -1) return 'last';
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${n}${s}`;
}

/** "A", "A and B", "A, B and C". */
export function joinWords(words: string[]) {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

/** Corners for one item in an M3 Expressive grouped list: round at the ends, tight between. */
export function segment(i: number, n: number) {
  if (n === 1) return 'rounded-3xl';
  if (i === 0) return 'rounded-t-3xl rounded-b-md';
  if (i === n - 1) return 'rounded-t-md rounded-b-3xl';
  return 'rounded-md';
}
