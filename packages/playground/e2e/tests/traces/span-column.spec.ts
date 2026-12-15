import type { MastraClient } from '@mastra/client-js';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { mockTraceQueryCapabilities } from '../__utils__/mock-trace-query-capabilities';
import { resetStorage } from '../__utils__/reset-storage';

const TRACE_ID = 'span-column-trace';

const rootSpan = {
  traceId: TRACE_ID,
  spanId: 'agent-root',
  parentSpanId: null,
  name: 'Weather agent run',
  spanType: 'agent_run',
  isEvent: false,
  entityType: 'agent',
  entityId: 'weather-agent',
  entityName: 'Weather Agent',
  startedAt: '2026-08-30T12:00:00.000Z',
  endedAt: '2026-08-30T12:00:01.000Z',
  createdAt: '2026-08-30T12:00:00.000Z',
  updatedAt: null,
  input: { messages: [{ role: 'user', content: 'Find the weather in Paris' }] },
  output: { text: 'Paris will be sunny today.' },
};

const toolSpan = {
  ...rootSpan,
  spanId: 'weather-tool',
  parentSpanId: 'agent-root',
  name: 'Weather lookup',
  spanType: 'tool_call',
  entityType: 'tool',
  entityId: 'weatherInfo',
  entityName: 'weatherInfo',
  startedAt: '2026-08-30T12:00:00.200Z',
  input: { location: 'Paris' },
  output: { temperature: 19, conditions: 'sunny' },
};

async function openTrace(page: Page) {
  await mockTraceQueryCapabilities(page);
  await page.route('**/api/observability/traces/query', route => {
    const response: Awaited<ReturnType<MastraClient['queryTraces']>> = { traces: [], page: { next: null } };
    return route.fulfill({ json: response });
  });
  await page.route(`**/api/observability/traces/${TRACE_ID}`, route =>
    route.fulfill({ json: { traceId: TRACE_ID, spans: [rootSpan, toolSpan] } }),
  );
  await page.route(`**/api/observability/traces/${TRACE_ID}/spans/${toolSpan.spanId}`, route =>
    route.fulfill({ json: { span: toolSpan } }),
  );
  await page.route('**/api/observability/feedback?**', route =>
    route.fulfill({ json: { feedback: [], pagination: { page: 0, perPage: 10, total: 0, hasMore: false } } }),
  );
  await page.goto(`/traces?traceId=${TRACE_ID}`);
  await expect(page.getByLabel(`View details for span ${toolSpan.name}`)).toBeVisible();
}

const spanTree = (page: Page) => page.locator('[data-trace-column="main"]');
const drawer = (page: Page) => page.getByRole('dialog', { name: 'Trace details' });
const widthOf = async (locator: Locator) => Math.round((await locator.boundingBox())?.width ?? 0);

/**
 * The span tree's width at every frame for `durationMs`: long enough for the drawer to finish resizing.
 * A frame without the span tree records -1, so a tree that unmounts mid-transition fails the width check.
 */
const spanTreeWidthsFor = (page: Page, durationMs: number) =>
  page.evaluate(
    duration =>
      new Promise<number[]>(resolve => {
        const widths: number[] = [];
        const start = performance.now();
        const sample = () => {
          const column = document.querySelector('[data-trace-column="main"]');
          widths.push(column ? Math.round(column.getBoundingClientRect().width) : -1);
          if (performance.now() - start < duration) requestAnimationFrame(sample);
          else resolve(widths);
        };
        requestAnimationFrame(sample);
      }),
    durationMs,
  );

/**
 * FEATURE: Span details beside the span tree
 * USER STORY: A trace reviewer opens a span's details next to the span tree, and closes them, without losing
 * their place in the tree.
 * BEHAVIOR UNDER TEST: The drawer widens as a span opens and narrows as it closes, while the span tree keeps its
 * width at every frame, with or without animations.
 */
test.describe('Span column', () => {
  // Wide enough for the drawer to grow by the span column's full width.
  test.use({ viewport: { width: 1920, height: 1080 } });

  test.afterEach(async () => {
    await resetStorage();
  });

  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    test.describe(`when reduced motion is set to ${reducedMotion}`, () => {
      test.use({ reducedMotion });

      test('keeps the span tree at its width while a span opens and closes', async ({ page }) => {
        await openTrace(page);
        const treeWidth = await widthOf(spanTree(page));
        const traceOnlyWidth = await widthOf(drawer(page));

        const [opening] = await Promise.all([
          spanTreeWidthsFor(page, 700),
          page.getByLabel(`View details for span ${toolSpan.name}`).click(),
        ]);

        await expect(page.getByRole('button', { name: 'Close span' })).toBeVisible();
        expect(await widthOf(drawer(page))).toBeGreaterThan(traceOnlyWidth);
        expect(new Set(opening)).toEqual(new Set([treeWidth]));

        const [closing] = await Promise.all([
          spanTreeWidthsFor(page, 700),
          page.getByRole('button', { name: 'Close span' }).click(),
        ]);

        await expect.poll(() => widthOf(drawer(page))).toBe(traceOnlyWidth);
        expect(new Set(closing)).toEqual(new Set([treeWidth]));
      });
    });
  }
});
