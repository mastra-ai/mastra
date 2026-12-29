const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/** Git and the file route may disagree on a line's byte order mark and carriage return, which show nothing. */
const readable = (line: string | undefined) => line?.replace(/^\uFEFF/, '').replace(/\r$/, '');

/**
 * The lines a unified diff adds, counting from 0. The diff and the file are read apart, so only lines the file still
 * holds where the diff puts them count.
 */
export function addedLines(patch: string | undefined, lines: readonly string[]): ReadonlySet<number> {
  const added = new Set<number>();
  if (!patch) return added;
  let line = 0;
  let left = 0;
  for (const text of patch.split('\n')) {
    if (left <= 0) {
      const hunk = HUNK.exec(text);
      if (hunk) {
        line = Number(hunk[1]) - 1;
        left = hunk[2] === undefined ? 1 : Number(hunk[2]);
      }
      continue;
    }
    if (text.startsWith('-') || text.startsWith('\\')) continue;
    if (text.startsWith('+') && readable(lines[line]) === readable(text.slice(1))) added.add(line);
    line++;
    left--;
  }
  return added;
}
