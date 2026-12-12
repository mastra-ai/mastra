// No imports: the server and both front ends load this.

/**
 * Observation text without the engine's separators between chunks, and with a `Date:` line that
 * repeats the previous one dropped: each observation group starts with its date.
 */
export function readableLines(text: string): string[] {
  let date: string | undefined;
  return text.split('\n').filter(raw => {
    const line = raw.trim();
    if (/^--- message boundary( \([^)]*\))? ---$/.test(line)) return false;
    if (!line.startsWith('Date:')) return true;
    const repeated = line === date;
    date = line;
    return !repeated;
  });
}
