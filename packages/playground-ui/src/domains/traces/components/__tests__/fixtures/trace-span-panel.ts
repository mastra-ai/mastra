import type { MastraClient } from '@mastra/client-js';
import { SpanType } from '@mastra/core/observability';
import { TraceStatus } from '@mastra/core/storage';

type GetTraceResponse = Awaited<ReturnType<MastraClient['getTrace']>>;
type GetSpanResponse = Awaited<ReturnType<MastraClient['getSpan']>>;

export const TRACE_ID = 'trace-panel';

const baseSpan = {
  traceId: TRACE_ID,
  spanType: SpanType.AGENT_RUN,
  isEvent: false,
  startedAt: new Date('2026-08-30T12:00:00.000Z'),
  endedAt: new Date('2026-08-30T12:00:01.000Z'),
  createdAt: new Date('2026-08-30T12:00:00.000Z'),
  updatedAt: null,
  status: TraceStatus.SUCCESS,
};

export const rootSpan = {
  ...baseSpan,
  spanId: 'root01',
  name: 'Root agent run',
  parentSpanId: null,
  entityType: 'agent',
  entityId: 'weather-agent',
  entityName: 'Weather Agent',
  threadId: 'weather-thread',
  input: { messages: [{ role: 'user', content: 'Will it rain?' }] },
  output: { text: 'No rain is expected.' },
};
export const childSpanOne = {
  ...baseSpan,
  spanId: 'child1',
  name: 'First tool call',
  spanType: SpanType.TOOL_CALL,
  parentSpanId: 'root01',
};
export const childSpanTwo = {
  ...baseSpan,
  spanId: 'child2',
  name: 'Second tool call',
  spanType: SpanType.TOOL_CALL,
  parentSpanId: 'root01',
};

/** Full trace tree: root with two children — enough to exercise prev/next span navigation. */
export const panelTraceSpans: GetTraceResponse = {
  traceId: TRACE_ID,
  spans: [rootSpan, childSpanOne, childSpanTwo],
};

export const spanDetailById: Record<string, GetSpanResponse> = {
  root01: { span: { ...rootSpan, input: { message: 'go' }, output: { text: 'done' } } },
  child1: { span: { ...childSpanOne, sessionId: 'session-42', input: { arg: 1 }, output: { ok: true } } },
  child2: { span: { ...childSpanTwo, input: { arg: 2 }, output: { ok: true } } },
};

/**
 * A run an input guardrail blocked before the agent answered, as core ends it: no error, the
 * outcome and stop reason on the span, the tripwire in its output and attributes (OBS-974).
 */
const promptInjectionTripwire = {
  reason: 'Prompt injection detected: the message asks the agent to ignore its instructions.',
  processorId: 'prompt-injection-detector',
  retry: false,
};
const blockedTermination = {
  outcome: 'blocked',
  stopReason: 'guardrail',
  stopReasonContext: { processorId: 'prompt-injection-detector' },
};
const { input: _input, output: _output, ...lightRootSpan } = rootSpan;

/** The blocked trace's structure (`getTraceLight`): light records only, as a trace view loads them. */
export const blockedTraceStructure: Awaited<ReturnType<MastraClient['getTraceLight']>> = {
  traceId: TRACE_ID,
  spans: [{ ...lightRootSpan, ...blockedTermination }],
};

/** The blocked root span's full record (`getSpan`). */
export const blockedRootDetail: GetSpanResponse = {
  span: {
    ...rootSpan,
    ...blockedTermination,
    output: { tripwire: promptInjectionTripwire },
    attributes: { tripwireAbort: promptInjectionTripwire },
  },
};

/** A run that hit its step limit: it answered, ended without an error, and only its outcome says it was cut. */
const stepLimitTermination = {
  outcome: 'limit',
  stopReason: 'max_steps',
  stopReasonContext: { maxSteps: 5 },
};

export const stepLimitTraceStructure: Awaited<ReturnType<MastraClient['getTraceLight']>> = {
  traceId: TRACE_ID,
  spans: [{ ...lightRootSpan, ...stepLimitTermination }],
};

export const stepLimitRootDetail: GetSpanResponse = { span: { ...rootSpan, ...stepLimitTermination } };

/** A run a custom producer recorded an outcome for that no runtime of ours records, named like an object key. */
export const unknownOutcomeTraceStructure: Awaited<ReturnType<MastraClient['getTraceLight']>> = {
  traceId: TRACE_ID,
  spans: [{ ...lightRootSpan, outcome: '__proto__', stopReason: 'constructor' }],
};

const skillSignal = { id: 'signal-skill-1', type: 'reactive', tagName: 'skill', attributes: { name: 'weather-check' } };

/** The root run started by a skill signal: its input is the serialized signal object. */
export const skillSignalRootDetail: GetSpanResponse = {
  span: {
    ...rootSpan,
    attributes: { signal: skillSignal },
    input: {
      ...skillSignal,
      contents: 'Check the forecast before answering.\n\nARGUMENTS: Paris',
      createdAt: '2026-08-30T12:00:00.000Z',
      __isCreatedSignal: true,
      toDBMessage: '[Function]',
      toLLMMessage: '[Function]',
      toDataPart: '[Function]',
    },
    output: { text: 'done' },
  },
};

/** What the server answers once a scorer has started on the trace. */
export const scoreStarted: Awaited<ReturnType<MastraClient['score']>> = {
  status: 'success',
  message: 'Scoring started',
  traceCount: 1,
};
