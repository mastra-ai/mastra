// Seeded spans and logs for the local fixture's regional query services. Rows use the columns the
// Platform's query service returns for trace lists, light timelines and span details.

export type ObservabilityRow = Record<string, unknown> & { traceId?: string; parentSpanId?: string | null };

interface SpanSeed {
  traceId: string;
  spanId: string;
  parentSpanId?: string | null;
  name: string;
  spanType: string;
  startedAt: string;
  endedAt?: string | null;
  error?: unknown;
  entityName?: string;
  entityId?: string;
  entityType?: string;
  environment?: string | null;
  threadId?: string;
  runId?: string;
  input?: unknown;
  output?: unknown;
  isEvent?: boolean;
}

function span(seed: SpanSeed): ObservabilityRow {
  return {
    parentSpanId: null,
    endedAt: null,
    error: null,
    entityType: null,
    entityId: null,
    entityName: null,
    environment: null,
    threadId: null,
    resourceId: null,
    runId: null,
    input: null,
    output: null,
    attributes: null,
    metadata: null,
    isEvent: false,
    ...seed,
  };
}

const at = (minute: number, second = 0) =>
  new Date(Date.UTC(2026, 11, 14, 8, minute, second)).toISOString().replace('.000Z', 'Z');

function local() {
  const spans: ObservabilityRow[] = [
    span({
      traceId: 'trace-support',
      spanId: 'support-root',
      name: 'agent run: Support',
      spanType: 'agent_run',
      startedAt: at(50),
      endedAt: at(50, 4),
      entityType: 'agent',
      entityId: 'support',
      entityName: 'Support',
      threadId: 'seed-thread',
      runId: 'run-support',
      input: { messages: [{ role: 'user', content: 'Where is my order?' }] },
      output: { text: 'Your order shipped this morning.' },
    }),
    span({
      traceId: 'trace-support',
      spanId: 'support-llm',
      parentSpanId: 'support-root',
      name: 'llm: mock-model',
      spanType: 'model_generation',
      startedAt: at(50, 1),
      endedAt: at(50, 3),
      entityName: 'Support',
      input: { prompt: 'Where is my order?' },
      output: { text: 'Calling lookup-order first.' },
    }),
    span({
      traceId: 'trace-support',
      spanId: 'support-tool',
      parentSpanId: 'support-llm',
      name: 'tool: lookup-order',
      spanType: 'tool_call',
      startedAt: at(50, 2),
      endedAt: at(50, 3),
      entityName: 'Support',
      input: { orderId: 'A-1001' },
      output: { status: 'shipped', carrier: 'Parcelline' },
    }),
    span({
      traceId: 'trace-nightly',
      spanId: 'nightly-root',
      name: 'workflow run: nightly-sync',
      spanType: 'workflow_run',
      startedAt: at(40),
      endedAt: at(40, 9),
      entityType: 'workflow_run',
      entityName: 'nightly-sync',
      environment: 'production',
      runId: 'run-nightly',
      error: {
        message: 'Database unavailable: postgres://sync:hunter2@db.internal/app?token=abc123',
        category: 'USER',
      },
    }),
    span({
      // Its parent was never indexed; the timeline must still show it.
      traceId: 'trace-nightly',
      spanId: 'nightly-orphan',
      parentSpanId: 'nightly-missing',
      name: 'step: write-batch',
      spanType: 'workflow_step',
      startedAt: at(40, 5),
      endedAt: at(40, 9),
      environment: 'production',
      output: { written: 0, note: '\u001b]0;pwned\u0007terminal title injection' },
    }),
    span({
      traceId: 'trace-staging',
      spanId: 'staging-root',
      name: 'agent run: Publisher',
      spanType: 'agent_run',
      startedAt: at(55),
      entityType: 'agent',
      entityId: 'publisher',
      entityName: 'Publisher',
      environment: 'staging',
      runId: 'run-staging',
    }),
  ];
  for (let index = 0; index < 30; index++) {
    spans.push(
      span({
        traceId: `trace-health-${String(index).padStart(2, '0')}`,
        spanId: `health-${index}`,
        name: `workflow run: health-check ${String(index).padStart(2, '0')}`,
        spanType: 'workflow_run',
        startedAt: at(10, index),
        endedAt: at(10, index),
        entityType: 'workflow_run',
        entityName: 'health-check',
        environment: 'production',
      }),
    );
  }
  const logs: ObservabilityRow[] = [
    {
      logId: 'log-1',
      timestamp: at(40, 2),
      level: 'info',
      message: 'nightly-sync started',
      data: null,
      traceId: 'trace-nightly',
      spanId: 'nightly-root',
      entityName: 'nightly-sync',
      environment: 'production',
    },
    {
      logId: 'log-2',
      timestamp: at(40, 8),
      level: 'error',
      message: 'Connection refused with Authorization: Bearer sk-live-secret',
      data: null,
      traceId: 'trace-nightly',
      spanId: 'nightly-orphan',
      entityName: 'nightly-sync',
      environment: 'production',
    },
    {
      logId: 'log-3',
      timestamp: at(55, 1),
      level: 'warn',
      message: 'Publisher is waiting for approval',
      data: null,
      traceId: 'trace-staging',
      spanId: 'staging-root',
      entityName: 'Publisher',
      environment: 'staging',
    },
  ];
  const scores: ObservabilityRow[] = [
    {
      scoreId: 'score-support',
      timestamp: at(20, 3),
      traceId: 'trace-support',
      spanId: 'support-root',
      scorerId: 'answer-relevancy',
      scorerName: 'Answer relevancy',
      score: 0.92,
      reason: 'Answered with the order status. Authorization: Bearer sk-score-secret',
      entityType: 'agent',
      entityName: 'Support',
      environment: 'production',
    },
    {
      scoreId: 'score-staging',
      timestamp: at(55, 2),
      traceId: 'trace-staging',
      spanId: 'staging-root',
      scorerId: 'toxicity',
      scorerName: 'Toxicity',
      score: 0.05,
      reason: 'No toxic language.',
      entityType: 'agent',
      entityName: 'Publisher',
      environment: 'staging',
    },
  ];
  return { spans, logs, scores };
}

function second() {
  return {
    spans: [
      span({
        traceId: 'trace-second',
        spanId: 'second-root',
        name: 'agent run: EU concierge',
        spanType: 'agent_run',
        startedAt: at(30),
        endedAt: at(30, 2),
        entityType: 'agent',
        entityId: 'concierge',
        entityName: 'EU concierge',
        environment: 'preview-two',
      }),
    ],
    logs: [],
  };
}

/** Rows by region, then project. Each project's rows exist only in the region it reports to. */
export function observabilityRows(): Record<
  'us' | 'eu',
  Record<string, { spans: ObservabilityRow[]; logs: ObservabilityRow[]; scores?: ObservabilityRow[] }>
> {
  return {
    us: { 'local-project': local() },
    eu: { 'second-project': second() },
  };
}
