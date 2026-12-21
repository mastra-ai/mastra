import type { MastraClient } from '@mastra/client-js';
import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { mockTraceQueryCapabilities } from '../__utils__/mock-trace-query-capabilities';
import { resetStorage } from '../__utils__/reset-storage';

const TRACE_ID = 'partial-thread-trace';
const USER_INPUT = 'Find the weather in Paris';
const ASSISTANT_OUTPUT = 'Paris will be sunny today.';
const COMMENT = 'Verified against the tool result.';

const rootSpan = {
  traceId: TRACE_ID,
  spanId: 'agent-root',
  parentSpanId: null,
  name: 'Weather agent run',
  spanType: 'agent_run',
  isEvent: false,
  threadId: 'partial-thread-id',
  entityType: 'agent',
  entityId: 'weather-agent',
  entityName: 'Weather Agent',
  startedAt: '2026-08-30T12:00:00.000Z',
  endedAt: '2026-08-30T12:00:01.000Z',
  createdAt: '2026-08-30T12:00:00.000Z',
  updatedAt: null,
  input: {
    __isCreatedSignal: true,
    id: 'user-signal-1',
    type: 'user',
    tagName: 'user',
    contents: [{ type: 'text', text: USER_INPUT }],
    createdAt: '2026-08-30T12:00:00.000Z',
  },
  output: { text: ASSISTANT_OUTPUT },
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
  attributes: { toolCallId: 'weather-call' },
};

async function mockPartialThread(page: Page) {
  let comments: Array<Record<string, unknown>> = [];

  await page.route('**/api/observability/traces/query', route => {
    expect(route.request().method()).toBe('POST');
    const response: Awaited<ReturnType<MastraClient['queryTraces']>> = { traces: [], page: { next: null } };
    return route.fulfill({ json: response });
  });
  await page.route(`**/api/observability/traces/${TRACE_ID}`, route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ traceId: TRACE_ID, spans: [rootSpan, toolSpan] }),
    }),
  );
  await page.route('**/api/mcp/v0/servers', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ servers: [], totalCount: 0 }),
    }),
  );
  await page.route('**/api/observability/feedback?**', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        feedback: comments,
        pagination: { page: 0, perPage: 10, total: comments.length, hasMore: false },
      }),
    }),
  );
  await page.route('**/api/observability/feedback', route => {
    const body = route.request().postDataJSON();
    comments = [
      {
        feedbackId: 'comment-1',
        timestamp: '2026-08-30T12:01:00.000Z',
        traceId: TRACE_ID,
        feedbackSource: 'user',
        feedbackType: 'comment',
        value: body.feedback.value,
      },
    ];
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
  });
}

async function openPartialThread(page: Page) {
  await mockTraceQueryCapabilities(page);
  await mockPartialThread(page);
  await page.goto(`/traces?traceId=${TRACE_ID}`);
  await expect(page.getByRole('tab', { name: 'Messages' })).toBeVisible();
}

/**
 * FEATURE: Messages trace tab
 * USER STORY: A trace reviewer can inspect an agent turn as chat in the trace drawer and leave a trace comment.
 * BEHAVIOR UNDER TEST: The drawer opens sized to its header on the Span tree tab. Stored spans become a read-only chat
 * in the main column's Messages tab, and feedback is sent from the toolbar's Feedback popover.
 */
test.describe('Messages trace tab', () => {
  test.afterEach(async () => {
    await resetStorage();
  });

  test.describe('when an agent trace with a thread is selected', () => {
    test('opens on the span tree in a drawer sized to its header', async ({ page }) => {
      await openPartialThread(page);

      await expect(page.getByRole('tab', { name: 'Span tree' })).toHaveAttribute('aria-selected', 'true');
      // 56rem: wide enough for the trace's metadata on one row, and no wider.
      const drawer = page.getByRole('dialog', { name: 'Trace details' });
      await expect.poll(async () => (await drawer.boundingBox())?.width).toBe(896);
      await expect(page.getByTestId('messages-panel')).toHaveCount(0);
    });

    test('renders the user input, assistant response, and tool execution in the Messages tab', async ({ page }) => {
      await openPartialThread(page);

      await page.getByRole('tab', { name: 'Messages' }).click();

      await expect(page.getByTestId('messages-panel')).toBeVisible();
      await expect(page.getByText(USER_INPUT)).toBeVisible();
      await expect(page.getByText(ASSISTANT_OUTPUT)).toBeVisible();
      await expect(page.getByRole('button', { name: 'weatherInfo' })).toBeVisible();
    });

    test('sends feedback from the toolbar Feedback popover', async ({ page }) => {
      await openPartialThread(page);

      await page
        .getByRole('toolbar', { name: 'Trace actions' })
        .getByRole('button', { name: /^Feedback/ })
        .click();
      const feedback = page.getByRole('dialog', { name: 'Trace feedback' });
      await feedback.getByPlaceholder('Leave feedback').fill(COMMENT);
      await feedback.getByRole('button', { name: 'Send feedback' }).click();

      await expect(feedback.getByText(COMMENT)).toBeVisible();
    });
  });
});
