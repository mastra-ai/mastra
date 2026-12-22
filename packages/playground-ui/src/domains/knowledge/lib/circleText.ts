/** The text with any word wider than the circle cut short with an ellipsis, so words never break mid-way. */
export function fitWords(text: string, maxChars: number): string {
  return text
    .split(/(\s+|(?<=:))/)
    .map(word => (word.length > maxChars && !/^\s+$/.test(word) ? `${word.slice(0, maxChars - 1)}\u2026` : word))
    .join('');
}

/**
 * How many lines the text wraps to at `maxChars` a line, the way the circle lays its name out: words kept whole,
 * breaking at spaces and after a colon (the circle puts a break opportunity there, with no space).
 */
export function wrappedLineCount(text: string, maxChars: number): number {
  const pieces = fitWords(text, maxChars)
    .split(/\s+/)
    .filter(Boolean)
    .flatMap(word => word.split(/(?<=:)/).map((part, index) => ({ part, spaced: index === 0 })));
  let lines = 0;
  let used = 0;
  for (const { part, spaced } of pieces) {
    const needed = used + (spaced ? 1 : 0) + part.length;
    if (used > 0 && needed <= maxChars) {
      used = needed;
      continue;
    }
    lines += 1;
    used = part.length;
  }
  return lines;
}
