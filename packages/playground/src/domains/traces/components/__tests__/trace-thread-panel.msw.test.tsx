// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { TraceFeedbackTab } from '../trace-feedback-tab';
import { TraceThreadPanel } from '../trace-thread-panel';
import type { TraceThreadPanelProps } from '../trace-thread-panel';
import {
  queryPageFromList,
  traceQueryCapabilities,
  THREAD_ID,
  spanADetail,
  threadTracesList,
  traceASpans,
  traceBSpans,
} from './fixtures/thread-traces';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

// jsdom does not implement scrollIntoView, which the thread view uses to reveal the anchored trace.
const scrollIntoView = vi.fn();
beforeAll(() => {
  Element.prototype.scrollIntoView = scrollIntoView;
});
beforeEach(() => scrollIntoView.mockClear());
afterEach(() => vi.restoreAllMocks());

// The API returns traces newest-first (startedAt DESC).
const newestFirstList = { ...threadTracesList, spans: [threadTracesList.spans[1], threadTracesList.spans[0]] };

const installHandlers = () => {
  server.use(
    http.get(`${TEST_BASE_URL}/api/observability/capabilities`, () => HttpResponse.json(traceQueryCapabilities)),
    http.post(`${TEST_BASE_URL}/api/observability/traces/query`, () =>
      HttpResponse.json(queryPageFromList(newestFirstList)),
    ),
    http.get(`${TEST_BASE_URL}/api/observability/traces/light`, () => HttpResponse.json(newestFirstList)),
    http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId/spans/:spanId`, () => HttpResponse.json(spanADetail)),
    http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId`, ({ params }) =>
      HttpResponse.json(params.traceId === 'trace-b' ? traceBSpans : traceASpans),
    ),
    http.get(`${TEST_BASE_URL}/api/observability/feedback`, () =>
      HttpResponse.json({ feedback: [], pagination: { page: 0, perPage: 10, total: 0, hasMore: false } }),
    ),
    http.get(`${TEST_BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json({ servers: [], totalCount: 0 })),
  );
};

// jsdom has no layout: mock heights per `data-testid` so the anchored row can decide to expand.
const mockHeights = (heights: Record<string, number>) => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const height = heights[this.closest<HTMLElement>('[data-testid]')?.dataset.testid ?? ''] ?? 0;
    return { height, width: 100, top: 0, left: 0, right: 100, bottom: height, x: 0, y: 0, toJSON: () => ({}) };
  });
};

const renderPanel = (props: Partial<TraceThreadPanelProps> = {}) =>
  renderWithProviders(
    <TestLinkProvider>
      <TraceThreadPanel
        threadId={THREAD_ID}
        turnFeedback={traceId => <TraceFeedbackTab key={traceId} traceId={traceId} variant="thread" />}
        onOpenScore={() => {}}
        open
        onClose={() => {}}
        {...props}
      />
    </TestLinkProvider>,
  );

describe('TraceThreadPanel', () => {
  describe('given a thread with two traces', () => {
    it('shows every turn of the thread, all rows collapsed', async () => {
      mockHeights({ 'trace-row-messages': 300, 'trace-row-timeline': 900 });
      installHandlers();
      const { queryClient } = renderPanel();

      expect(await screen.findByText('Chef agent run')).not.toBeNull();
      expect(await screen.findByText('Chef agent follow-up')).not.toBeNull();
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));

      expect(screen.getByRole('heading', { name: /Thread/ }).textContent).toContain(THREAD_ID);
      expect(screen.queryAllByRole('button', { name: 'Collapse' })).toHaveLength(0);
    });

    it('when rendered, then the panel opens wide and only takes the full frame once a span is selected', async () => {
      installHandlers();
      const { queryClient } = renderPanel();
      const dialog = () => screen.getByRole('dialog', { name: `Thread ${THREAD_ID}` });

      expect(await screen.findByText('Chef agent follow-up')).not.toBeNull();
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(dialog().className).toContain('w-4/5');

      fireEvent.click(await screen.findByText('Chef agent run'));

      await waitFor(() => expect(dialog().className).toContain('w-full'));
    });

    it('when rendered, then it is stacked at depth 2 by default', async () => {
      installHandlers();
      const { queryClient } = renderPanel();

      const dialog = await screen.findByRole('dialog', { name: `Thread ${THREAD_ID}` });
      expect(dialog.getAttribute('data-depth')).toBe('2');
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    });

    it('when "Back to trace" is clicked, then onClose is called', async () => {
      installHandlers();
      const onClose = vi.fn();
      const { queryClient } = renderPanel({ onClose });

      fireEvent.click(await screen.findByRole('button', { name: 'Back to trace' }));
      expect(onClose).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    });

    it('when the drawer is dismissed with close, then clicking "Close thread" calls onClose', async () => {
      installHandlers();
      const onClose = vi.fn();
      const { queryClient } = renderPanel({ onClose, dismiss: 'close' });

      fireEvent.click(await screen.findByRole('button', { name: 'Close thread' }));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: 'Back to trace' })).toBeNull();
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    });

    it('when Escape is pressed, then onClose is called', async () => {
      installHandlers();
      const onClose = vi.fn();
      const { queryClient } = renderPanel({ onClose });

      const dialog = await screen.findByRole('dialog', { name: `Thread ${THREAD_ID}` });
      fireEvent.keyDown(dialog, { key: 'Escape' });
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    });
  });
});
