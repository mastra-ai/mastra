import { safeText } from '../conversation.js';
import { STEP_TIMEOUT_SECONDS } from '../editor/exec.js';
import type { SandboxExec } from '../editor/exec.js';

export interface DiffLine {
  kind: 'context' | 'add' | 'remove' | 'gap';
  text: string;
  /** Line number in the file on disk; removed lines carry the number they had in the last commit. */
  line?: number;
}

/** One file that differs from the last commit, as it is on the sandbox's disk. */
export interface ChangedFile {
  /** Relative to the directory the agent works in. */
  path: string;
  status: 'added' | 'modified' | 'deleted';
  added: number;
  removed: number;
  /** When it was last written, in ms since the epoch; a deleted file has none. */
  modifiedAt?: number;
  binary: boolean;
  lines: DiffLine[];
  /** The diff was longer than `DIFF_LINES` and is cut. */
  truncated: boolean;
}

export type DiskChanges =
  | {
      status: 'changed';
      dir: string;
      files: ChangedFile[];
      /** Changed files past `FILE_LIMIT`, not read. */ more: number;
    }
  | { status: 'unavailable'; message: string };

/** Changed files read per refresh, newest first. */
const FILE_LIMIT = 40;
/** Diff lines kept per file. */
const DIFF_LINES = 2000;

// Every file under $DIR that differs from HEAD (or, before the first commit, from nothing), tracked or
// new, newest first: a header with its status, mtime and line counts, then its unified diff. Names are
// read unquoted so non-ASCII ones survive. `stat -c` is GNU; `stat -f` is the BSD fallback.
const CHANGES = `cd "$DIR" 2>/dev/null || exit 3
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 4
base=$(git rev-parse -q --verify HEAD) || base=$(git hash-object -t tree /dev/null)
tab=$(printf '\\t')
list=$({
  git -c core.quotePath=false diff --name-status --no-renames --relative "$base"
  git -c core.quotePath=false ls-files --others --exclude-standard | sed 's/^/?\\t/'
} | while IFS="$tab" read -r st file; do
  [ -n "$file" ] || continue
  t=$(stat -c %Y -- "$file" 2>/dev/null || stat -f %m -- "$file" 2>/dev/null || echo 0)
  printf '%s\\t%s\\t%s\\n' "$t" "$st" "$file"
done | sort -t "$tab" -k1,1nr -k3)
total=$(printf '%s' "$list" | grep -c .)
echo "dir=$PWD"
echo "total=$total"
printf '%s\\n' "$list" | head -n "$LIMIT" | while IFS="$tab" read -r t st file; do
  [ -n "$file" ] || continue
  if [ "$st" = "?" ]; then
    counts=$(git diff --no-index --numstat -- /dev/null "$file" 2>/dev/null)
    body() { git -c core.quotePath=false diff --no-color --no-ext-diff --no-index -U3 -- /dev/null "$file"; }
  else
    counts=$(git diff --numstat --no-renames "$base" -- "$file")
    body() { git -c core.quotePath=false diff --no-color --no-ext-diff --no-renames -U3 "$base" -- "$file"; }
  fi
  printf '\\036file\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$st" "$t" "$(printf '%s' "$counts" | cut -f1)" "$(printf '%s' "$counts" | cut -f2)" "$file"
  body | head -n "$LINES"
done`;

/** What has changed under `dir` in the sandbox since the last commit, read from its disk. */
export async function readChanges(exec: SandboxExec, dir: string): Promise<DiskChanges> {
  const result = await exec(CHANGES, {
    env: { DIR: dir, LIMIT: String(FILE_LIMIT), LINES: String(DIFF_LINES + 4) },
    timeoutSeconds: STEP_TIMEOUT_SECONDS,
  });
  if (result.exitCode === 3) return { status: 'unavailable', message: `${dir} doesn't exist in the sandbox.` };
  if (result.exitCode === 4)
    return { status: 'unavailable', message: `No base to diff against: ${dir} isn't a git repository.` };
  if (result.exitCode !== 0)
    return {
      status: 'unavailable',
      message: safeText(result.stderr.trim()) || `Reading the changes exited with ${result.exitCode}.`,
    };
  return parseChanges(result.stdout, dir);
}

/** Parses what `CHANGES` prints. */
export function parseChanges(output: string, fallbackDir: string): DiskChanges & { status: 'changed' } {
  const [preamble = '', ...records] = output.split('\x1efile\t');
  const dir = /^dir=(.*)$/m.exec(preamble)?.[1] ?? fallbackDir;
  const total = Number(/^total=(\d+)$/m.exec(preamble)?.[1] ?? 0);
  const files = records.map(parseFile);
  return { status: 'changed', dir, files, more: Math.max(0, total - files.length) };
}

function parseFile(record: string): ChangedFile {
  const [header = '', ...body] = record.replace(/\r\n/g, '\n').split('\n');
  const [st = '', time = '0', added = '', removed = '', ...name] = header.split('\t');
  const status = st === '?' || st === 'A' ? 'added' : st === 'D' ? 'deleted' : 'modified';
  const seconds = Number(time);
  const binary = added === '-' || body.some(line => /^Binary files .* differ$/.test(line));
  const { lines, truncated } = binary ? { lines: [], truncated: false } : diffLines(body);
  return {
    path: safeText(name.join('\t')),
    status,
    added: Number(added) || 0,
    removed: Number(removed) || 0,
    ...(status !== 'deleted' && seconds > 0 ? { modifiedAt: seconds * 1000 } : {}),
    binary,
    lines,
    truncated,
  };
}

/** A unified diff's hunks as lines at their real numbers, with gaps for the unchanged lines between. */
export function diffLines(diff: string[]): { lines: DiffLine[]; truncated: boolean } {
  const lines: DiffLine[] = [];
  let old = 0;
  let fresh = 0;
  let inHunk = false;
  let kept = 0;
  for (const raw of diff) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      const start = Number(hunk[2]);
      const skipped = start - (inHunk ? fresh : 1);
      if (skipped > 0) lines.push({ kind: 'gap', text: `${skipped} unchanged line${skipped === 1 ? '' : 's'}` });
      old = Number(hunk[1]);
      fresh = start;
      inHunk = true;
      continue;
    }
    // A real context line keeps its leading space, so an empty one is the record's trailing newline.
    if (!inHunk || raw === '' || raw.startsWith('\\')) continue;
    if (kept++ >= DIFF_LINES) return { lines, truncated: true };
    const text = safeText(raw.slice(1));
    if (raw.startsWith('+')) lines.push({ kind: 'add', text, line: fresh++ });
    else if (raw.startsWith('-')) lines.push({ kind: 'remove', text, line: old++ });
    else {
      lines.push({ kind: 'context', text, line: fresh++ });
      old++;
    }
  }
  return { lines, truncated: false };
}
