// Failure analysis over observability records. Everything here is derived from the spans, logs and
// scores it is given: the tools return these facts and the model narrates them. Redaction and the
// per-field text cap happen where results leave the tools, in ./index.ts.

import type {
  PlatformScoreRecord,
  PlatformSpanDetail,
  PlatformSpanSummary,
  PlatformTraceSummary,
} from '../observability/index';

/** How much evidence one diagnosis carries, whatever the size of the trace. */
export const DIAGNOSIS_LIMITS = {
  /** Erroring spans described in full, the earliest point of failure first. */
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
} as const;

/** Parents followed at most, so a malformed parent chain can't loop. */
const MAX_DEPTH = 256;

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
  /** Tool calls beside or under this span, in start order. */
  around: StepView[];
}

const view = (span: PlatformSpanSummary): StepView => ({
  spanId: span.spanId,
  name: span.name,
  spanType: span.spanType,
  status: span.status,
  durationMs: span.durationMs,
});

const byStart = (a: PlatformSpanSummary, b: PlatformSpanSummary) =>
  (a.startedAt ?? '').localeCompare(b.startedAt ?? '') || a.spanId.localeCompare(b.spanId);

/** A span's error as one line: its message, and its category when it has one. */
export function errorText(error: unknown): string {
  if (error == null) return '';
  if (typeof error === 'string') return error;
  if (typeof error === 'object') {
    const { message, category, name } = error as Record<string, unknown>;
    if (typeof message === 'string' && message) {
      const kind = typeof category === 'string' ? category : typeof name === 'string' ? name : undefined;
      return kind ? `${message} (${kind})` : message;
    }
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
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
  const names = chain.map(span => span.name);
  if (names.length <= DIAGNOSIS_LIMITS.path) return names;
  return [names[0]!, '…', ...names.slice(-(DIAGNOSIS_LIMITS.path - 2))];
}

export interface FailureEvidence {
  root: StepView | undefined;
  spanCount: number;
  errorCount: number;
  /** Erroring spans, the earliest point of failure first: the deepest one, then the earliest. */
  errors: ErrorEvidence[];
  slowest: Array<StepView & { shareOfRun: number | null }>;
  /** Model spans to read details for, in start order. */
  modelSpanIds: string[];
}

/** What a trace's spans show about how it failed. */
export function failureEvidence(spans: readonly PlatformSpanSummary[]): FailureEvidence {
  const root = rootOf(spans);
  const chain = ancestry(spans);
  const erroring = spans
    .filter(span => span.status === 'error')
    .map(span => ({ span, chain: chain(span) }))
    .sort((a, b) => b.chain.length - a.chain.length || byStart(a.span, b.span));
  const errors = erroring.slice(0, DIAGNOSIS_LIMITS.errors).map(({ span, chain: path }) => {
    const around = spans
      .filter(
        other =>
          other.spanId !== span.spanId &&
          other.spanType === 'tool_call' &&
          ((span.parentSpanId !== null && other.parentSpanId === span.parentSpanId) ||
            other.parentSpanId === span.spanId),
      )
      .sort(byStart)
      .slice(0, DIAGNOSIS_LIMITS.around)
      .map(view);
    return {
      ...view(span),
      path: pathNames(path),
      error: errorText(span.error) || 'The span is marked failed but recorded no error.',
      startedAt: span.startedAt,
      around,
    };
  });
  const total = root?.durationMs ?? null;
  const slowest = spans
    .filter(span => span !== root && span.durationMs !== null)
    .sort((a, b) => b.durationMs! - a.durationMs! || byStart(a, b))
    .slice(0, DIAGNOSIS_LIMITS.slowest)
    .map(span => ({
      ...view(span),
      shareOfRun: total ? Math.round((span.durationMs! / total) * 100) / 100 : null,
    }));
  return {
    root: root ? view(root) : undefined,
    spanCount: spans.length,
    errorCount: erroring.length,
    errors,
    slowest,
    modelSpanIds: spans
      .filter(span => span.spanType === 'model_generation')
      .sort(byStart)
      .slice(0, DIAGNOSIS_LIMITS.models)
      .map(span => span.spanId),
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

/** One sentence of fact about how a trace failed, for the model to build its answer on. */
export function findingFor(trace: { name: string; status: string }, evidence: FailureEvidence): string {
  const first = evidence.errors[0];
  if (!first) {
    return evidence.root?.status === 'running'
      ? `${trace.name} is still running; no span has failed yet.`
      : `No span in ${trace.name} recorded an error; its status is ${trace.status}.`;
  }
  const more = evidence.errorCount > 1 ? ` ${evidence.errorCount} spans failed in all.` : '';
  const under = first.path.length > 1 ? ` under ${first.path.slice(0, -1).join(' → ')}` : '';
  return `${first.name} failed first${under}: ${first.error}.${more}`;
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

/** Where two runs part ways, step by step in start order below their roots. */
export function compareRuns(
  failing: readonly PlatformSpanSummary[],
  passing: readonly PlatformSpanSummary[],
): RunComparison {
  const failingRoot = rootOf(failing);
  const passingRoot = rootOf(passing);
  const a = failing.filter(span => span !== failingRoot).sort(byStart);
  const b = passing.filter(span => span !== passingRoot).sort(byStart);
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
        why: `The same step ended ${left.status} in the failing run and ${right.status} in the passing one.`,
      };
      break;
    }
  }
  const names = (spans: PlatformSpanSummary[]) =>
    new Set(spans.filter(span => span.spanType !== 'model_generation').map(span => span.name));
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
  name: trace.name,
  agent: trace.entityName,
  startedAt: trace.startedAt,
  durationMs: trace.durationMs,
  error: trace.errorPreview ?? (trace.error != null ? errorText(trace.error) : null),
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
