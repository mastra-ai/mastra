export type BuildLogLineKind = 'step' | 'stderr' | 'stdout' | 'plain';

export interface BuildLogLine {
  kind: BuildLogLineKind;
  /** The entry's time in epoch milliseconds, when the line carries one. */
  at?: number;
  level?: string;
  /** The build step the line belongs to: `Step 8/15`, or a phase such as `Base` or `Config`. */
  label?: string;
  /** The step's number and the build's step count, for a numbered step. */
  step?: { index: string; total: string };
  /** The step came from the cache, so it did not run in this build. */
  cached?: boolean;
  text: string;
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const TIMESTAMP = /^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]\s*/;
const LEVEL = /^\[(debug|info|warn|error)\]\s*/i;
/** A builder step, or a named phase such as `base`, `config`, `certs` or `optimize`. */
const STEP = /^(CACHED )?\[(?:builder (\d+)\/(\d+)|(?!stdout\]|stderr\])([a-z][\w-]*))\]\s*/;
const STREAM = /^\[(stderr|stdout)\]:?\s?/;
/** The layer digest E2B appends to a step line. */
const DIGEST = /\s*\[[0-9a-f]{64}\]$/;

/**
 * Splits one provider log line into its parts. E2B lines read
 * `[2026-12-07T18:36:31.000Z] [info] message` and Platform lines
 * `[info] message`. A message names its step (`[builder 8/15] RUN …`,
 * `CACHED [builder 3/15] …`, or a phase like `[base] …` or `[config] …`), and a command's output follows the
 * step as `[stdout]: …` or `[stderr]: …`.
 */
export function parseBuildLogLine(raw: string): BuildLogLine {
  let rest = raw.replace(ANSI, '');
  const line: Omit<BuildLogLine, 'kind' | 'text'> = {};

  const timestamp = TIMESTAMP.exec(rest);
  if (timestamp) {
    const at = Date.parse(timestamp[1] ?? '');
    if (!Number.isNaN(at)) line.at = at;
    rest = rest.slice(timestamp[0].length);
  }
  const level = LEVEL.exec(rest);
  if (level) {
    line.level = (level[1] ?? '').toLowerCase();
    rest = rest.slice(level[0].length);
  }
  const step = STEP.exec(rest);
  if (step) {
    const [prefix, cached, index, total, phase] = step;
    if (phase) line.label = phase.charAt(0).toUpperCase() + phase.slice(1);
    else if (index && total) {
      line.label = `Step ${index}/${total}`;
      line.step = { index, total };
    }
    if (cached) line.cached = true;
    rest = rest.slice(prefix.length);
  }
  const stream = STREAM.exec(rest);
  if (stream) return { ...line, kind: stream[1] as 'stderr' | 'stdout', text: rest.slice(stream[0].length) };
  if (step) return { ...line, kind: 'step', text: rest.replace(DIGEST, '') };
  return { ...line, kind: 'plain', text: rest };
}
