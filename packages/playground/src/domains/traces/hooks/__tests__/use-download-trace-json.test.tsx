// @vitest-environment jsdom
import { SpanType } from '@mastra/core/observability';
import type { TraceRecord } from '@mastra/core/storage';
import { MastraReactProvider } from '@mastra/react';
import { useTraceSpans } from '@mastra/react/hooks/traces';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDownloadTraceJson } from '../use-download-trace-json';
import { resumedTrace, suspendedTrace } from './fixtures/trace-spans';
import { server } from '@/test/msw-server';

// jsdom's Blob exposes no `.text()`, and the global `Response` doesn't recognize it.
function readBlobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

type ToastPromiseArgs = {
  myPromise: Promise<unknown>;
  loadingMessage: string;
  successMessage: string;
  errorMessage: string;
};

// Keep the toast side effect out of the test, but still consume the promise so its
// rejection is handled and `isPending` can settle — and record what the user is told.
const toastCalls = vi.hoisted(() => [] as ToastPromiseArgs[]);
vi.mock('@mastra/playground-ui/utils/toast', () => ({
  toast: {
    promise: (args: ToastPromiseArgs) => {
      toastCalls.push(args);
      return args.myPromise.catch(() => {});
    },
  },
}));

const BASE_URL = 'http://localhost:4111';
const TRACE_ID = '566f00c7d2e2';

// Minimal full-trace payload. The download serializes whatever `getTrace` returns, so the
// downloaded bytes must equal this fixture — including the heavy input/output fields that the
// lightweight panel spans omit.
const timestamp = new Date('2026-06-10T00:00:00.000Z');
const traceFixture = {
  traceId: TRACE_ID,
  spans: [
    {
      spanId: 'span-1',
      traceId: TRACE_ID,
      parentSpanId: null,
      name: 'agent run',
      spanType: SpanType.AGENT_RUN,
      isEvent: false,
      startedAt: timestamp,
      input: { prompt: 'hello' },
      output: { text: 'hi there' },
      metadata: { foo: 'bar' },
      attributes: { usage: { totalTokens: 42 } },
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ],
} satisfies TraceRecord;

function makeWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </MastraReactProvider>
  );
}

let createObjectURL: ReturnType<typeof vi.spyOn>;
let clickedDownloadAttr: string | undefined;

beforeEach(() => {
  toastCalls.length = 0;
  clickedDownloadAttr = undefined;
  createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clickedDownloadAttr = this.download;
  });
});

afterEach(() => {
  cleanup();
  server.resetHandlers();
  vi.restoreAllMocks();
});

describe('useDownloadTraceJson', () => {
  describe('when downloading a trace that has gained spans', () => {
    it('updates the displayed trace to match the download', async () => {
      let response = suspendedTrace;
      const requested = vi.fn();
      server.use(
        http.get(`${BASE_URL}/api/observability/traces/${suspendedTrace.traceId}`, () => {
          requested();
          return HttpResponse.json(response);
        }),
      );
      const { result } = renderHook(
        () => ({
          trace: useTraceSpans({
            traceId: suspendedTrace.traceId,
            queryOptions: { enabled: !!suspendedTrace.traceId },
          }),
          download: useDownloadTraceJson(),
        }),
        { wrapper: makeWrapper() },
      );
      await waitFor(() => expect(result.current.trace.data?.spans).toHaveLength(1));
      response = resumedTrace;
      act(() => {
        void result.current.download.download(suspendedTrace.traceId);
      });
      await waitFor(() => expect(result.current.download.isPending).toBe(false));
      await waitFor(() => expect(result.current.trace.data?.spans).toHaveLength(2));
      expect(requested).toHaveBeenCalledTimes(2);
      expect(createObjectURL).toHaveBeenCalledTimes(1);
    });
  });
  it('fetches the full trace and downloads it as trace-<id>.json', async () => {
    server.use(http.get(`${BASE_URL}/api/observability/traces/:traceId`, () => HttpResponse.json(traceFixture)));

    const { result } = renderHook(() => useDownloadTraceJson(), { wrapper: makeWrapper() });

    act(() => {
      void result.current.download(TRACE_ID);
    });
    expect(result.current.isPending).toBe(true);

    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const firstCall = createObjectURL.mock.calls[0];
    assert(firstCall, 'Expected createObjectURL call');
    const [blob] = firstCall as [Blob];
    await expect(readBlobText(blob)).resolves.toBe(JSON.stringify(traceFixture, null, 2));
    expect(clickedDownloadAttr).toBe(`trace-${TRACE_ID}.json`);
  });

  it('gives the toast the words for every stage of the download', async () => {
    server.use(http.get(`${BASE_URL}/api/observability/traces/:traceId`, () => HttpResponse.json(traceFixture)));

    const { result } = renderHook(() => useDownloadTraceJson(), { wrapper: makeWrapper() });

    act(() => {
      void result.current.download(TRACE_ID);
    });
    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(toastCalls).toHaveLength(1);
    expect(toastCalls[0]?.loadingMessage).toBe('Preparing trace download…');
    expect(toastCalls[0]?.successMessage).toBe('Trace downloaded');
    expect(toastCalls[0]?.errorMessage).toBe('Failed to download trace');
  });

  it('ignores a second request while the first is still in flight', async () => {
    server.use(http.get(`${BASE_URL}/api/observability/traces/:traceId`, () => HttpResponse.json(traceFixture)));

    const { result } = renderHook(() => useDownloadTraceJson(), { wrapper: makeWrapper() });

    act(() => {
      void result.current.download(TRACE_ID);
    });
    act(() => {
      void result.current.download(TRACE_ID);
    });

    await waitFor(() => expect(result.current.isPending).toBe(false));

    // One file and one toast \u2014 an impatient second click changes nothing.
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(toastCalls).toHaveLength(1);
  });

  describe('when the caller waits for the download', () => {
    it('settles once the file is saved', async () => {
      server.use(http.get(`${BASE_URL}/api/observability/traces/:traceId`, () => HttpResponse.json(traceFixture)));
      const { result } = renderHook(() => useDownloadTraceJson(), { wrapper: makeWrapper() });

      await act(() => result.current.download(TRACE_ID));

      expect(createObjectURL).toHaveBeenCalledTimes(1);
    });

    it('settles without throwing when the trace fetch fails, the toast reporting it', async () => {
      server.use(
        http.get(`${BASE_URL}/api/observability/traces/:traceId`, () => new HttpResponse(null, { status: 500 })),
      );
      const { result } = renderHook(() => useDownloadTraceJson(), { wrapper: makeWrapper() });

      await expect(act(() => result.current.download(TRACE_ID))).resolves.toBeUndefined();
    });
  });

  it('does not download when the trace fetch fails and resets the pending state', async () => {
    server.use(
      http.get(`${BASE_URL}/api/observability/traces/:traceId`, () => new HttpResponse(null, { status: 500 })),
    );

    const { result } = renderHook(() => useDownloadTraceJson(), { wrapper: makeWrapper() });

    act(() => {
      void result.current.download(TRACE_ID);
    });

    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(createObjectURL).not.toHaveBeenCalled();
  });
});
