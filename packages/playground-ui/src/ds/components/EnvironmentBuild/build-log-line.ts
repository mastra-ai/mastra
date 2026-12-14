export type BuildLogLineKind = 'step' | 'stderr' | 'stdout' | 'plain' | 'result';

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
  /** A repository step's outcome, printed by the template as a `::mastra-repo-result` line. */
  /** A repository step run through the build helper, read from its `RUN` command. */
  repoStep?: { action: string; repo?: string; args: string[] };
  /** On a helper step: the result line it printed, once {@link pairRepoResults} found it. */
  outcome?: NonNullable<BuildLogLine['result']>;
  /** On a result line: it belongs to the step above it, which now shows it. */
  paired?: boolean;
  result?: {
    repo: string;
    step: string;
    status: 'ok' | 'failed';
    error?: string;
    path?: string;
    url?: string;
    /** The exit code of a failed setup command. */
    exitCode?: number;
  };
  text: string;
}

// Same as `REPO_RESULT_PREFIX` in `@internal/workspace`, which this published package can't import.
const REPO_RESULT_PREFIX = '::mastra-repo-result ';

function parseRepoResult(text: string): BuildLogLine['result'] {
  const start = text.indexOf(REPO_RESULT_PREFIX);
  if (start < 0) return undefined;
  try {
    const value = JSON.parse(text.slice(start + REPO_RESULT_PREFIX.length).trim()) as Record<string, unknown>;
    const { repo, step, status, error, path, url, exitCode } = value;
    if (typeof repo !== 'string' || typeof step !== 'string' || (status !== 'ok' && status !== 'failed')) {
      return undefined;
    }
    return {
      repo,
      step,
      status,
      ...(typeof error === 'string' && error.trim() ? { error: error.trim() } : {}),
      ...(typeof path === 'string' && path ? { path } : {}),
      ...(typeof url === 'string' && url ? { url } : {}),
      ...(typeof exitCode === 'number' ? { exitCode } : {}),
    };
  } catch {
    return undefined;
  }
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
  if (stream) {
    const text = rest.slice(stream[0].length);
    const result = parseRepoResult(text);
    if (result) return { ...line, kind: 'result', result, text };
    return { ...line, kind: stream[1] as 'stderr' | 'stdout', text };
  }
  if (step) {
    const text = rest.replace(DIGEST, '');
    const repoStep = parseRepoStep(text);
    return { ...line, kind: 'step', text, ...(repoStep ? { repoStep } : {}) };
  }
  return { ...line, kind: 'plain', text: rest };
}

const HELPER_INSTALL = /^RUN : install the mastra-repo build helper\b/;
const WORKSPACE_MARKER = /^RUN mkdir -p .*> "\.mastra-sandbox\/workspace-setup"(?: && (.*))?$/;
const HELPER_CALL = /^RUN (?:\w+=\S* )*sh \.mastra-sandbox\/mastra-repo (.*)$/;

/** The build helper step a `RUN` line runs, with its arguments unquoted. */
function parseRepoStep(text: string): BuildLogLine['repoStep'] {
  if (HELPER_INSTALL.test(text)) return { action: 'install', args: [] };
  const workspace = WORKSPACE_MARKER.exec(text);
  // The last workspace setup command writes the marker before it runs; an old build wrote it as its own step.
  if (workspace)
    return workspace[1] ? { action: 'workspace-setup', args: [workspace[1]] } : { action: 'workspace-done', args: [] };
  const call = HELPER_CALL.exec(text);
  if (!call) return undefined;
  const [action, repo, ...args] = shellWords(call[1] ?? '');
  if (!action) return undefined;
  return { action, ...(repo ? { repo } : {}), args };
}

/** Splits a shell command line into words, undoing single and double quotes. */
function shellWords(input: string): string[] {
  const words: string[] = [];
  let word = '';
  let started = false;
  for (let i = 0; i < input.length; i++) {
    const char = input.charAt(i);
    if (char === "'") {
      const end = input.indexOf("'", i + 1);
      word += input.slice(i + 1, end < 0 ? undefined : end);
      i = end < 0 ? input.length : end;
      started = true;
    } else if (char === '"') {
      const end = input.indexOf('"', i + 1);
      word += input.slice(i + 1, end < 0 ? undefined : end);
      i = end < 0 ? input.length : end;
      started = true;
    } else if (char === '\\' && i + 1 < input.length) {
      word += input.charAt(++i);
      started = true;
    } else if (char === ' ') {
      if (started) words.push(word);
      word = '';
      started = false;
    } else {
      word += char;
      started = true;
    }
  }
  if (started) words.push(word);
  return words;
}

/**
 * Hands each build helper step the result line it printed, so the step can
 * show how it went, and marks those result lines as paired. A result belongs
 * to the nearest helper step above it for the same repository and step.
 */
/**
 * Pairs each helper step with the result line it printed, and names the workspace setup commands that follow them.
 */
export function pairRepoResults(lines: BuildLogLine[]): BuildLogLine[] {
  const out = lines.map(line => ({ ...line }));
  let open: BuildLogLine | undefined;
  let afterHelpers = false;
  for (const line of out) {
    // The template runs the workspace's setup commands as plain `RUN` steps after every repository step.
    if (line.kind === 'step' && !line.repoStep && afterHelpers && line.text.startsWith('RUN ')) {
      line.repoStep = { action: 'workspace-setup', args: [line.text.slice('RUN '.length)] };
    }
    if (line.repoStep) afterHelpers = true;
    if (line.kind === 'step') open = line.repoStep ? line : undefined;
    else if (line.result && open?.repoStep?.action === line.result.step && open.repoStep.repo === line.result.repo) {
      open.outcome = line.result;
      line.paired = true;
      open = undefined;
    }
  }
  return out;
}
