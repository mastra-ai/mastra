import { SpanType } from '@mastra/core/observability';
import type { ObservabilityStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('ObservabilityMSSQL.listTraces ordered by endedAt', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let observability: ObservabilityStorage;
  const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));

  beforeAll(async () => {
    db = await createTestDatabase('trace_order');
    const store = db.openStore();
    await store.init();
    observability = (await store.getStore('observability'))!;
    const ends: Array<[string, Date | null]> = [
      ['early', at(10)],
      ['running', null],
      ['late', at(20)],
    ];
    for (const [traceId, endedAt] of ends) {
      await observability.createSpan({
        span: {
          traceId,
          spanId: `span-${traceId}`,
          parentSpanId: null,
          name: traceId,
          spanType: SpanType.AGENT_RUN,
          isEvent: false,
          startedAt: at(0),
          endedAt,
        },
      });
    }
  });

  afterAll(async () => {
    await db?.drop();
  });

  // Same as the PostgreSQL store: a running trace counts as the newest.
  it.each([
    ['DESC', ['running', 'late', 'early']],
    ['ASC', ['early', 'late', 'running']],
  ] as const)('treats running traces as the newest (%s)', async (direction, expected) => {
    const { spans } = await observability.listTraces({ orderBy: { field: 'endedAt', direction } });
    expect(spans.map(span => span.traceId)).toEqual(expected);
  });

  it('keeps that order across pages', async () => {
    const pages: string[] = [];
    for (const page of [0, 1, 2]) {
      const { spans } = await observability.listTraces({
        orderBy: { field: 'endedAt', direction: 'DESC' },
        pagination: { page, perPage: 1 },
      });
      pages.push(...spans.map(span => span.traceId));
    }
    expect(pages).toEqual(['running', 'late', 'early']);
  });
});
