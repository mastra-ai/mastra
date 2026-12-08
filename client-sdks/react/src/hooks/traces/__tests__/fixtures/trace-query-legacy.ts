import type { MastraClient } from '@mastra/client-js';
import { EntityType, SpanType } from '@mastra/core/observability';
import { TraceStatus } from '@mastra/core/storage';

type ListTracesLightResponse = Awaited<ReturnType<MastraClient['listTracesLight']>>;

const startedAt = '2026-09-01T10:00:00.000Z';
const endedAt = '2026-09-01T10:01:00.000Z';

export const lastLegacyTracePage: ListTracesLightResponse = {
  pagination: { total: 2, page: 1, perPage: 1, hasMore: false },
  spans: [
    {
      traceId: 'trace-legacy-b',
      spanId: 'span-legacy-b',
      parentSpanId: null,
      name: 'Workflow run',
      spanType: SpanType.WORKFLOW_RUN,
      isEvent: false,
      startedAt,
      endedAt: null,
      status: TraceStatus.RUNNING,
      createdAt: startedAt,
      updatedAt: null,
    },
  ],
};
