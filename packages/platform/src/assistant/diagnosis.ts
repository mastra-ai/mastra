// Failure analysis over observability records. Everything here is derived from the spans, logs and
// scores it is given: the tools return these facts and the model narrates them. Redaction and the
// per-field text cap happen where results leave the tools, in ./index.ts.

import type {
  PlatformScoreRecord,
  PlatformSpanDetail,
  PlatformSpanSummary,
  PlatformTraceSummary,
} from '../observability/index';
import { redactForModel } from './redact';

/** How much evidence one diagnosis carries, whatever the size of the trace. */
export const DIAGNOSIS_LIMITS = {
  /**
   * Erroring spans described in full: where the run's failure leads, then failures off that path in
   * start order, then the cause's failed ancestors, nearest first (they mostly repeat its error).
   */
  errors: 3,
  /** Tool calls listed beside each erroring span. */
  around: 5,
  /** Slowest spans listed. */
  slowest: 3,
  /** Model spans whose details (model, usage) are read. */
  models: 5,
  /** Error and warning logs listed. */
  logs: 5,
  /** Scores listed. */
  scores: 5,
  /** Span names listed as present in only one of two compared runs. */
  onlyIn: 10,
  /** Ancestors named in a span's path; deeper paths keep the root and the nearest ones. */
  path: 6,
  /** Longest span name carried; telemetry names can be arbitrarily long. */
  name: 160,
} as const;

/** Parents followed at most, so a malformed parent chain can't loop. */
const MAX_DEPTH = 256;
/** Longest error quoted in a finding, so the sentence keeps its last clause under the text cap. */
const FINDING_ERROR = 400;

export interface StepView {
  spanId: string;
  name: string;
  spanType: string;
  status: string;
  durationMs: number | null;
}

export interface ErrorEvidence extends StepView {
  /** Names from the run's root down to this span. */
  path: string[];
  error: string;
  startedAt: string | null;
  /** Whether the span is on the chain of failures from the root down; one off it is a failure the run went on past. */
  onFailurePath: boolean;
  /** Tool calls beside or under this span, in start order. */
  around: StepView[];
}

const clip = (text: string) =>
  text.length > DIAGNOSIS_LIMITS.name ? `${text.slice(0, DIAGNOSIS_LIMITS.name - 1)}…` : text;

const view = (span: PlatformSpanSummary): StepView => ({
  spanId: span.spanId,
  name: clip(span.name),
  spanType: span.spanType,
  status: span.status,
  durationMs: span.durationMs,
});

const byStart = (a: PlatformSpanSummary, b: PlatformSpanSummary) =>
  (a.startedAt ?? '').localeCompare(b.startedAt ?? '') || a.spanId.localeCompare(b.spanId);

/** Redacts structure by key before it becomes text; the text is masked again wherever it's returned. */
const asText = (value: unknown) => {
  try {
    return JSON.stringify(redactForModel(value)) ?? String(value);
  } catch {
    return String(value);
  }
};

/**
 * A span's error as one line: its message, its category when it has one, and its details (often the
 * real evidence, such as an HTTP status). Error objects are redacted before they are turned into text.
 */
export function errorText(error: unknown): string {
  if (error == null) return '';
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && !Array.isArray(error)) {
    const { message, category, name, details } = error as Record<string, unknown>;
    if (typeof message === 'string' && message) {
      const kind = typeof category === 'string' ? category : typeof name === 'string' ? name : undefined;
      const said = kind ? `${message} (${kind})` : message;
      const more =
        details && typeof details === 'object' && Object.keys(details).length > 0
          ? ` · details ${asText(details)}`
          : '';
      return `${said}${more}`;
    }
  }
  return asText(error);
}

/** What an error says, without category or details: what a parent wrapping it would repeat. */
function messageOf(error: unknown): string {
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return errorText(error);
}

/** The run's root: the earliest span without a parent, or the earliest span when every one has a parent. */
export function rootOf(spans: readonly PlatformSpanSummary[]): PlatformSpanSummary | undefined {
  const sorted = [...spans].sort(byStart);
  return sorted.find(span => span.parentSpanId === null) ?? sorted[0];
}

function ancestry(spans: readonly PlatformSpanSummary[]) {
  const byId = new Map(spans.map(span => [span.spanId, span]));
  const chain = (span: PlatformSpanSummary): PlatformSpanSummary[] => {
    const out = [span];
    const seen = new Set([span.spanId]);
    let parent = span.parentSpanId ? byId.get(span.parentSpanId) : undefined;
    while (parent && !seen.has(parent.spanId) && out.length < MAX_DEPTH) {
      out.unshift(parent);
      seen.add(parent.spanId);
      parent = parent.parentSpanId ? byId.get(parent.parentSpanId) : undefined;
    }
    return out;
  };
  return chain;
}

function pathNames(chain: PlatformSpanSummary[]): string[] {
  const names = chain.map(span => clip(span.name));
  if (names.length <= DIAGNOSIS_LIMITS.path) return names;
  return [names[0]!, '…', ...names.slice(-(DIAGNOSIS_LIMITS.path - 2))];
}

export interface FailureEvidence {
  root: StepView | undefined;
  spanCount: number;
  errorCount: number;
  /** The span the run's failure leads to; undefined when the root did not fail. */
  cause: StepView | undefined;
  /** Erroring spans: the cause, failures off its path in start order, then its failed ancestors. */
  errors: ErrorEvidence[];
  /** Failed spans off the failure path: failures the run went on past. */
  offPathErrors: number;
  /** Whether the failure path was cut at its depth limit with failed spans still below. */
  pathCut: boolean;
  /** The slowest spans that do the work (no children), with their share of the run's duration. */
  slowest: Array<StepView & { shareOfRun: number | null }>;
  /** Model spans to read details for, in start order. */
  modelSpanIds: string[];
  /** Model calls in the trace, of which the first {@link DIAGNOSIS_LIMITS.models} are read. */
  modelCallCount: number;
}

/**
 * The chain of failures from the root down. At each failed span, the failed child whose error it
 * repeats wins (failures propagate up, often wrapped: "Error executing tool X: <the tool's error>");
 * without one, the last failed child does, since a run that went on after an earlier failure
 * recovered from it.
 */
function failurePath(spans: readonly PlatformSpanSummary[], root: PlatformSpanSummary | undefined) {
  if (!root || root.status !== 'error') return { path: [], cut: false };
  const children = new Map<string, PlatformSpanSummary[]>();
  for (const span of spans) {
    if (!span.parentSpanId) continue;
    const siblings = children.get(span.parentSpanId);
    if (siblings) siblings.push(span);
    else children.set(span.parentSpanId, [span]);
  }
  const path = [root];
  const seen = new Set([root.spanId]);
  const failedUnder = (span: PlatformSpanSummary) =>
    (children.get(span.spanId) ?? []).filter(child => child.status === 'error' && !seen.has(child.spanId));
  let current = root;
  while (path.length < MAX_DEPTH) {
    const failed = failedUnder(current);
    if (failed.length === 0) return { path, cut: false };
    const said = errorText(current.error);
    const repeated = failed.filter(child => {
      const message = messageOf(child.error);
      return message !== '' && said.includes(message);
    });
    const next = (repeated.length > 0 ? repeated : failed).sort(byStart).at(-1)!;
    path.push(next);
    seen.add(next.spanId);
    current = next;
  }
  return { path, cut: failedUnder(current).length > 0 };
}

/** What a trace's spans show about how it failed. */
export function failureEvidence(spans: readonly PlatformSpanSummary[]): FailureEvidence {
  const root = rootOf(spans);
  const chain = ancestry(spans);
  const { path: onPath, cut } = failurePath(spans, root);
  const cause = onPath.at(-1);
  const pathIds = new Set(onPath.map(span => span.spanId));
  const erroring = spans.filter(span => span.status === 'error');
  const offPath = erroring.filter(span => !pathIds.has(span.spanId)).sort(byStart);
  const ancestors = onPath.slice(0, -1).reverse();
  const ordered = cause ? [cause, ...offPath, ...ancestors] : offPath;
  const errors = ordered.slice(0, DIAGNOSIS_LIMITS.errors).map(span => {
    const around = spans
      .filter(
        other =>
          other.spanId !== span.spanId &&
          (other.spanType === 'tool_call' || other.spanType === 'mcp_tool_call') &&
          ((span.parentSpanId !== null && other.parentSpanId === span.parentSpanId) ||
            other.parentSpanId === span.spanId),
      )
      .sort(byStart)
      .slice(0, DIAGNOSIS_LIMITS.around)
      .map(view);
    return {
      ...view(span),
      path: pathNames(chain(span)),
      error: errorText(span.error) || 'The span is marked failed but recorded no error.',
      startedAt: span.startedAt,
      onFailurePath: pathIds.has(span.spanId),
      around,
    };
  });
  const total = root?.durationMs ?? null;
  const parents = new Set(spans.map(span => span.parentSpanId).filter(id => id !== null));
  const slowest = spans
    .filter(span => span !== root && !parents.has(span.spanId) && span.durationMs !== null)
    .sort((a, b) => b.durationMs! - a.durationMs! || byStart(a, b))
    .slice(0, DIAGNOSIS_LIMITS.slowest)
    .map(span => ({
      ...view(span),
      shareOfRun: total ? Math.round((span.durationMs! / total) * 100) / 100 : null,
    }));
  const modelSpans = spans.filter(span => span.spanType === 'model_generation').sort(byStart);
  return {
    root: root ? view(root) : undefined,
    spanCount: spans.length,
    errorCount: erroring.length,
    cause: cause ? view(cause) : undefined,
    errors,
    offPathErrors: offPath.length,
    pathCut: cut,
    slowest,
    modelSpanIds: modelSpans.slice(0, DIAGNOSIS_LIMITS.models).map(span => span.spanId),
    modelCallCount: modelSpans.length,
  };
}

export interface ModelUse {
  spanId: string;
  name: string;
  model: string | null;
  /** Token counts the span recorded, when it recorded them. */
  usage: { input: number | null; output: number | null; total: number | null } | null;
}

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** The model a span ran and the tokens it used, from the span's attributes. */
export function modelUse(detail: PlatformSpanDetail): ModelUse {
  const attributes = (detail.attributes && typeof detail.attributes === 'object' ? detail.attributes : {}) as Record<
    string,
    unknown
  >;
  const model = typeof attributes.model === 'string' ? attributes.model : null;
  const provider = typeof attributes.provider === 'string' ? attributes.provider : null;
  const raw =
    attributes.usage && typeof attributes.usage === 'object' ? (attributes.usage as Record<string, unknown>) : null;
  const input = raw ? (count(raw.inputTokens) ?? count(raw.promptTokens)) : null;
  const output = raw ? (count(raw.outputTokens) ?? count(raw.completionTokens)) : null;
  const total = raw ? (count(raw.totalTokens) ?? (input !== null && output !== null ? input + output : null)) : null;
  return {
    spanId: detail.spanId,
    name: detail.name,
    model: model && provider && !model.includes('/') ? `${provider}/${model}` : model,
    usage: raw && (input !== null || output !== null || total !== null) ? { input, output, total } : null,
  };
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** One sentence of fact about how a trace failed, for the model to build its answer on. */
export function findingFor(trace: { name: string; status: string }, evidence: FailureEvidence): string {
  const name = clip(trace.name);
  const first = evidence.errors[0];
  // Redacted before it's clipped, so a clip can't cut a secret short of the shape that masks it.
  const whole = first && String(redactForModel(first.error));
  const error = whole && whole.length > FINDING_ERROR ? `${whole.slice(0, FINDING_ERROR - 1)}…` : whole;
  if (!first) {
    return trace.status === 'running'
      ? `${name} is still running; no span has failed yet.`
      : `No span in ${name} recorded an error; its status is ${trace.status}.`;
  }
  const failed = plural(evidence.errorCount, 'span', 'spans');
  if (!evidence.cause) {
    return trace.status === 'running'
      ? `${name} is still running, and ${failed} failed so far; the earliest was ${first.name}: ${error}.`
      : `${name} ended ${trace.status}, but ${failed} failed and the run went on past ${evidence.errorCount === 1 ? 'it' : 'them'}; the earliest was ${first.name}: ${error}.`;
  }
  const via = first.path.length > 2 ? ` via ${first.path.slice(1, -1).join(' → ')}` : '';
  const at = first.spanId === evidence.root?.spanId ? ' with no failed span under it' : ` at ${first.name}${via}`;
  const off =
    evidence.offPathErrors > 0
      ? ` ${plural(evidence.offPathErrors, 'other span', 'other spans')} also failed, off that path.`
      : '';
  const cut = evidence.pathCut
    ? ` The failure path was followed ${MAX_DEPTH} spans down and stops there; failed spans go deeper.`
    : '';
  return `${name} failed${at}: ${error}.${off}${cut}`;
}

/**
 * What makes two steps the same step. Model spans are named after their model, so they match by
 * type alone; a model change is reported on its own rather than as a different step.
 */
const signature = (span: PlatformSpanSummary) =>
  span.spanType === 'model_generation' ? span.spanType : `${span.spanType} ${span.name}`;

export interface RunComparison {
  steps: { failing: number; passing: number };
  errors: { failing: number; passing: number };
  durationMs: { failing: number | null; passing: number | null };
  /** The first step where the runs differ, by start order; null when their steps match. Model calls match whatever their model. */
  divergence: { index: number; failing: StepView | null; passing: StepView | null; why: string } | null;
  /** Names of steps, other than model calls, that only one run took. */
  onlyInFailing: string[];
  onlyInPassing: string[];
}

const ended = (status: string) =>
  status === 'error'
    ? 'failed'
    : status === 'success'
      ? 'succeeded'
      : status === 'running'
        ? 'was still running'
        : `ended ${status}`;

/** Where two runs part ways, step by step in start order below their roots. */
export function compareRuns(
  failing: readonly PlatformSpanSummary[],
  passing: readonly PlatformSpanSummary[],
): RunComparison {
  const failingRoot = rootOf(failing);
  const passingRoot = rootOf(passing);
  const a = failing.filter(span => span !== failingRoot && !span.isEvent).sort(byStart);
  const b = passing.filter(span => span !== passingRoot && !span.isEvent).sort(byStart);
  let divergence: RunComparison['divergence'] = null;
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const left = a[index];
    const right = b[index];
    if (!left || !right) {
      divergence = {
        index,
        failing: left ? view(left) : null,
        passing: right ? view(right) : null,
        why: left ? 'The failing run has more steps.' : 'The failing run stopped here; the passing run went on.',
      };
      break;
    }
    if (signature(left) !== signature(right)) {
      divergence = { index, failing: view(left), passing: view(right), why: 'The runs took different steps.' };
      break;
    }
    if (left.status !== right.status) {
      divergence = {
        index,
        failing: view(left),
        passing: view(right),
        why: `The same step ${ended(left.status)} in the failing run and ${ended(right.status)} in the passing one.`,
      };
      break;
    }
  }
  const names = (spans: PlatformSpanSummary[]) =>
    new Set(spans.filter(span => span.spanType !== 'model_generation').map(span => clip(span.name)));
  const inA = names(a);
  const inB = names(b);
  return {
    steps: { failing: a.length, passing: b.length },
    errors: {
      failing: failing.filter(span => span.status === 'error').length,
      passing: passing.filter(span => span.status === 'error').length,
    },
    durationMs: { failing: failingRoot?.durationMs ?? null, passing: passingRoot?.durationMs ?? null },
    divergence,
    onlyInFailing: [...inA].filter(name => !inB.has(name)).slice(0, DIAGNOSIS_LIMITS.onlyIn),
    onlyInPassing: [...inB].filter(name => !inA.has(name)).slice(0, DIAGNOSIS_LIMITS.onlyIn),
  };
}

export interface FailingRun {
  traceId: string;
  name: string;
  agent: string | null;
  startedAt: string | null;
  durationMs: number | null;
  error: string | null;
}

export const failingRun = (trace: PlatformTraceSummary): FailingRun => ({
  traceId: trace.traceId,
  name: clip(trace.name),
  agent: trace.entityName,
  startedAt: trace.startedAt,
  durationMs: trace.durationMs,
  // The structured error is redacted by key before it becomes text; a preview was serialized upstream.
  error: trace.error != null ? errorText(trace.error) : trace.errorPreview,
});

export const scoreView = (score: PlatformScoreRecord) => ({
  traceId: score.traceId,
  spanId: score.spanId,
  scorer: score.scorerName ?? score.scorerId,
  score: score.score,
  reason: score.reason,
  agent: score.entityName,
  at: score.timestamp,
});
