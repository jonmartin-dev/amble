/**
 * Text over several lines, one entry each, without the bullets, numbers and tick boxes a list copied
 * from somewhere else brings along. A single line is kept just as it was typed.
 */
export function pastedLines(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return lines;
  return lines.map((l) => l.replace(/^(?:[-*•◦–]|\d{1,3}[.)])\s+/, '').replace(/^\[[ x]?\]\s*/i, '') || l);
}

/** A line longer than one may be, as several cut between words, so none of it is lost. */
export function cutInto(line: string, max: number): string[] {
  const out: string[] = [];
  let rest = line;
  while (rest.length > max) {
    const space = rest.lastIndexOf(' ', max);
    const at = space > 0 ? space : max;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).trimStart();
  }
  return [...out, rest];
}

/**
 * A name cut to the length it may have, at a word where there is one, and all of it to keep in the
 * notes when it was cut. Someone pasting a paragraph then loses nothing.
 */
export function fitName(text: string, max: number): { name: string; full: string | null } {
  if (text.length <= max) return { name: text, full: null };
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return { name: `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`, full: text };
}
