/** The text with any word wider than the circle cut short with an ellipsis, so words never break mid-way. */
export function fitWords(text: string, maxChars: number): string {
  return text
    .split(/(\s+|(?<=:))/)
    .map(word => (word.length > maxChars && !/^\s+$/.test(word) ? `${word.slice(0, maxChars - 1)}\u2026` : word))
    .join('');
}

/** How many lines the text wraps to at `maxChars` a line, words kept whole, the way the circle lays its name out. */
export function wrappedLineCount(text: string, maxChars: number): number {
  const words = fitWords(text, maxChars).split(/\s+/).filter(Boolean);
  let lines = 0;
  let used = 0;
  for (const word of words) {
    const needed = used === 0 ? word.length : used + 1 + word.length;
    if (used > 0 && needed <= maxChars) {
      used = needed;
      continue;
    }
    lines += 1;
    used = word.length;
  }
  return lines;
}
