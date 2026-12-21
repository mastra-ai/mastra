import { Mastra } from '@mastra/core/mastra';
import { SpanType, TracingEventType } from '@mastra/core/observability';
import type { AnyExportedSpan } from '@mastra/core/observability';
import { MockStore } from '@mastra/core/storage';
import { createStep } from '@mastra/core/workflows';
import { createWorkflow } from '@mastra/core/workflows/evented';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';

import { Observability } from './default';
import { TestExporter } from './exporters';

const empty = z.object({});

describe('scheduled evented workflow tracing', () => {
  let mastra: Mastra | undefined;

  afterEach(async () => {
    await mastra?.shutdown();
  });

  it('traces a run that the scheduler starts', async () => {
    const exporter = new TestExporter();
    const storage = new MockStore();
    const workflow = createWorkflow({
      id: 'scheduled',
      inputSchema: empty,
      outputSchema: empty,
      schedule: { cron: '0 0 1 1 *', inputData: {} },
    })
      .then(createStep({ id: 'only', inputSchema: empty, outputSchema: empty, execute: async () => ({}) }))
      .commit();
    mastra = new Mastra({
      logger: false,
      storage,
      workflows: { scheduled: workflow },
      observability: new Observability({
        configs: { default: { serviceName: 'scheduled', exporters: [exporter] } },
      }),
    });
    await mastra.startWorkers();

    const schedules = (await storage.getStore('schedules'))!;
    await expect.poll(async () => (await schedules.listSchedules()).length).toBe(1);
    const [schedule] = await schedules.listSchedules();
    await schedules.updateSchedule(schedule!.id, { nextFireAt: Date.now() - 1_000 });
    await mastra.scheduler!.tick();

    const ended = () =>
      exporter.getByEventType(TracingEventType.SPAN_ENDED).map(event => event.exportedSpan as AnyExportedSpan);
    await expect.poll(() => ended().filter(span => span.type === SpanType.WORKFLOW_STEP).length).toBe(1);
    await expect.poll(() => ended().filter(span => span.type === SpanType.WORKFLOW_RUN).length).toBe(1);

    const [runSpan] = ended().filter(span => span.type === SpanType.WORKFLOW_RUN);
    const [stepSpan] = ended().filter(span => span.type === SpanType.WORKFLOW_STEP);
    expect(runSpan!.outcome).toBe('success');
    expect(stepSpan!.parentSpanId).toBe(runSpan!.id);
  });
});
