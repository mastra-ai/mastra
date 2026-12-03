/**
 * @vitest-environment jsdom
 */
import type { Client, Transport } from '@modelcontextprotocol/client';
import type { McpUiHostCapabilities } from '@modelcontextprotocol/ext-apps';
import { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ObservabilityExplorer } from '../apps/observability-explorer/observability-explorer';
import { serveAndConnect } from './greeting-server';
import { FAILED_TRACE_ERROR, observabilityExplorerServer } from './observability-explorer-server';

// jsdom doesn't lay out, so Studio's virtualized lists would measure a zero-height viewport and draw no rows.
const restoreViewport: Array<() => void> = [];
beforeEach(() => {
  for (const [key, size] of [
    ['clientHeight', 720],
    ['clientWidth', 1024],
  ] as const) {
    const spy = vi.spyOn(HTMLElement.prototype, key, 'get').mockReturnValue(size);
    restoreViewport.push(() => spy.mockRestore());
  }
});

const hosts: Awaited<ReturnType<typeof serveAndConnect>>[] = [];
afterEach(async () => {
  restoreViewport.splice(0).forEach(restore => restore());
  vi.unstubAllGlobals();
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  await Promise.all(hosts.splice(0).map(host => host.close()));
});

/**
 * Has the model call `tool` on a real MCP server, then renders the app as a host's iframe runs it: an
 * `AppBridge` hands it the call's arguments and result and forwards its tool calls back to the server.
 */
async function openList(
  mcp: ReturnType<typeof observabilityExplorerServer>,
  tool: string,
  args: Record<string, unknown>,
  { capabilities = {}, meta }: { capabilities?: McpUiHostCapabilities; meta?: Record<string, unknown> } = {},
) {
  const host = await serveAndConnect(mcp.server);
  hosts.push(host);
  const client: Client = host.client;
  const called = await client.callTool({ name: tool, arguments: args });
  const result = meta ? { ...called, _meta: { ...called._meta, ...meta } } : called;
  const { tools } = await client.listTools();
  mcp.calls.length = 0;

  const parent = { postMessage: (message: unknown) => hostTransport.onmessage?.(structuredClone(message) as never) };
  Object.defineProperty(window, 'parent', { configurable: true, get: () => parent });
  const hostTransport: Transport = {
    start: async () => {},
    close: async () => {},
    send: async message => {
      const event = new MessageEvent('message', { data: structuredClone(message) });
      Object.defineProperty(event, 'source', { value: parent });
      window.dispatchEvent(event);
    },
  };
  const bridge = new AppBridge(
    client,
    { name: 'test-host', version: '1.0.0' },
    { serverTools: {}, ...capabilities },
    { hostContext: { toolInfo: { id: 1, tool: tools.find(listed => listed.name === tool)! } } },
  );
  bridge.oninitialized = async () => {
    await bridge.sendToolInput({ arguments: args });
    await bridge.sendToolResult(result as Parameters<AppBridge['sendToolResult']>[0]);
  };
  await bridge.connect(hostTransport);

  render(<ObservabilityExplorer />);
  return bridge;
}

const text = (content: { type: string; text?: string }[] | undefined) =>
  content?.map(block => block.text ?? '').join('') ?? '';

const lastHour = () => ({
  from: new Date(Date.now() - 3_600_000).toISOString(),
  to: new Date(Date.now() + 60_000).toISOString(),
});

it("shows the model's trace filters as chips and keeps the rest applied until the user clears it", async () => {
  const mcp = observabilityExplorerServer({ traceQuery: true });
  const where = { op: 'eq', left: { path: 'entityName' }, right: { literal: 'support-agent' } };
  await openList(mcp, 'query_traces', { timeRange: lastHour(), where, textSearch: 'refund' });

  expect(await screen.findByText('support-agent')).toBeTruthy();
  expect(screen.queryByText('weather-agent')).toBeNull();
  const banner = "Also filtered by conditions from the conversation that the filter bar can't show.";
  expect(screen.getByText(banner)).toBeTruthy();
  // Every trace query carried the predicate (from the chip) and the text search, and passed the real request schema.
  await waitFor(() => expect(mcp.calls.some(call => call.tool === 'query_traces')).toBe(true), { timeout: 3000 });
  for (const query of mcp.calls.filter(call => call.tool === 'query_traces')) {
    expect(JSON.stringify(query.args.where)).toContain('support-agent');
    expect(query.args.textSearch).toBe('refund');
  }

  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));

  await waitFor(() => expect(screen.queryByText(banner)).toBeNull());
  await waitFor(() => expect(mcp.calls.at(-1)?.args.textSearch).toBeUndefined());
  // The chip is the user's filter now: clearing the leftover conditions keeps it.
  expect(JSON.stringify(mcp.calls.at(-1)?.args.where)).toContain('support-agent');
  expect(screen.queryByText('weather-agent')).toBeNull();
});

it('opens a picked trace on the timeline through get_trace', async () => {
  const mcp = observabilityExplorerServer({ traceQuery: true });
  await openList(mcp, 'query_traces', { timeRange: lastHour() });

  fireEvent.click(await screen.findByText('weather-agent'));

  expect(await screen.findByLabelText("View details for span agent run: 'weather-agent'")).toBeTruthy();
  expect(mcp.calls.at(-1)).toEqual({ tool: 'get_trace', args: { traceId: 'trace-1' } });
  expect(screen.getByRole('button', { name: 'Back to the list' })).toBeTruthy();
});

/** An observer that sees its targets in view as soon as it observes them: the list's end is always reached. */
class InViewObserver implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = '';
  readonly scrollMargin = '';
  readonly thresholds: ReadonlyArray<number> = [];
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(target: Element) {
    const rect = target.getBoundingClientRect();
    const entry: IntersectionObserverEntry = {
      isIntersecting: true,
      target,
      boundingClientRect: rect,
      intersectionRect: rect,
      intersectionRatio: 1,
      rootBounds: null,
      time: 0,
    };
    this.callback([entry], this);
  }
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

it('keeps the listed traces when a later page fails, and loads it on "Try again"', async () => {
  vi.stubGlobal('IntersectionObserver', InViewObserver);
  let failLaterPages = true;
  const mcp = observabilityExplorerServer({ traceQuery: true, tracePages: { failLaterPages: () => failLaterPages } });
  await openList(mcp, 'query_traces', { timeRange: lastHour() });
  expect(await screen.findByText('weather-agent')).toBeTruthy();

  expect((await screen.findByRole('alert', {}, { timeout: 3000 })).textContent).toContain(
    'Could not load more traces.',
  );
  expect(screen.getByText('weather-agent')).toBeTruthy();

  failLaterPages = false;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

  expect(await screen.findByText('support-agent')).toBeTruthy();
  expect(screen.getByText('weather-agent')).toBeTruthy();
});

/** Opens the Threads tab, then the weather run's thread, and waits for its turn's spans. */
async function openWeatherThread() {
  fireEvent.click(await screen.findByRole('tab', { name: 'Threads' }));
  fireEvent.click(await screen.findByText('what is the weather?'));
  const drawer = await screen.findByRole('dialog', { name: 'Thread thread-weather' });
  await within(drawer).findByLabelText("View details for span tool: 'get-weather'");
  return drawer;
}

it('opens a thread from the Threads tab, and a span of its turn beside it through get_span', async () => {
  const mcp = observabilityExplorerServer({ traceQuery: true, threads: true });
  await openList(mcp, 'query_traces', { timeRange: lastHour() });

  const drawer = await openWeatherThread();
  fireEvent.click(within(drawer).getByLabelText("View details for span tool: 'get-weather'"));

  expect(await within(drawer).findByRole('region', { name: "tool: 'get-weather'" })).toBeTruthy();
  expect(mcp.calls.at(-1)).toEqual({ tool: 'get_span', args: { traceId: 'trace-1', spanId: 'tool' } });
});

it('reopens a thread without the span that was open when it closed', async () => {
  const mcp = observabilityExplorerServer({ traceQuery: true, threads: true });
  await openList(mcp, 'query_traces', { timeRange: lastHour() });
  const drawer = await openWeatherThread();
  fireEvent.click(within(drawer).getByLabelText("View details for span tool: 'get-weather'"));
  await within(drawer).findByRole('region', { name: "tool: 'get-weather'" });

  fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread thread-weather' })).toBeNull());
  const reopened = await openWeatherThread();

  expect(within(reopened).queryByRole('region', { name: "tool: 'get-weather'" })).toBeNull();
});

/**
 * Rests the mouse on an element, as a reader does to open its hover card. Like a real pointer, it enters the
 * element and each of its ancestors: enter events don't bubble, and the card's trigger may wrap the text.
 */
const hover = (element: HTMLElement) => {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    fireEvent.pointerEnter(node, { pointerType: 'mouse' });
    fireEvent.mouseEnter(node);
  }
  fireEvent.pointerMove(element, { pointerType: 'mouse' });
  fireEvent.mouseMove(element);
};

it("shows a failed trace's full error on hover, read through get_span", async () => {
  const mcp = observabilityExplorerServer({ traceQuery: true, failedTrace: true });
  await openList(mcp, 'query_traces', { timeRange: lastHour() });

  hover(await screen.findByText(FAILED_TRACE_ERROR.preview));

  expect(await screen.findByText(FAILED_TRACE_ERROR.message)).toBeTruthy();
  expect(mcp.calls).toContainEqual({ tool: 'get_span', args: { traceId: 'trace-2', spanId: 'root' } });
});

it("draws a model span's tool calls with their results in the thread's Output tab", async () => {
  const mcp = observabilityExplorerServer({ traceQuery: true, threads: true });
  await openList(mcp, 'query_traces', { timeRange: lastHour() });
  const drawer = await openWeatherThread();

  fireEvent.click(within(drawer).getByLabelText("View details for span llm: 'gpt-5'"));
  const detail = await within(drawer).findByRole('region', { name: "llm: 'gpt-5'" });
  fireEvent.click(within(detail).getByRole('tab', { name: 'Output' }));

  fireEvent.click(await within(detail).findByRole('button', { name: /get weather/i }));

  expect(await within(detail).findByText(/"forecast": "Sunny"/)).toBeTruthy();
});

it("lists each turn's feedback on its Feedback tab when the store keeps feedback", async () => {
  const mcp = observabilityExplorerServer({ traceQuery: true, threads: true, feedback: true });
  await openList(mcp, 'query_traces', { timeRange: lastHour() });
  const drawer = await openWeatherThread();

  fireEvent.click(await within(drawer).findByRole('tab', { name: /Feedback/ }));

  expect(await within(drawer).findByText('Forecast checked on trace-1')).toBeTruthy();
});

it("shows the thread as loading until its first turns' spans arrive, then the turns", async () => {
  let release = () => {};
  const traceHeld = new Promise<void>(resolve => (release = resolve));
  const mcp = observabilityExplorerServer({ traceQuery: true, threads: true, traceHeld });
  await openList(mcp, 'query_traces', { timeRange: lastHour() });
  fireEvent.click(await screen.findByRole('tab', { name: 'Threads' }));
  fireEvent.click(await screen.findByText('what is the weather?'));
  const drawer = await screen.findByRole('dialog', { name: 'Thread thread-weather' });
  await waitFor(() => expect(mcp.calls.some(call => call.tool === 'get_trace')).toBe(true));

  expect(within(drawer).queryByRole('tab', { name: /Messages/ })).toBeNull();

  release();
  expect(await within(drawer).findByRole('tab', { name: /Messages/ })).toBeTruthy();
});

it("offers each turn's Scores tab", async () => {
  const mcp = observabilityExplorerServer({ traceQuery: true, threads: true });
  await openList(mcp, 'query_traces', { timeRange: lastHour() });
  const drawer = await openWeatherThread();

  expect(within(drawer).getByRole('tab', { name: /Scores/ })).toBeTruthy();
});

// Studio sends list paging as query-string text; the tool only takes integers.
it('lists traces from a store without trace queries', async () => {
  const mcp = observabilityExplorerServer({ traceQuery: false });
  await openList(mcp, 'list_traces', {});

  expect(await screen.findByText('weather-agent')).toBeTruthy();
  expect(screen.getByText('support-agent')).toBeTruthy();
  const list = mcp.calls.find(call => call.tool === 'list_traces');
  expect(typeof list?.args.page).toBe('number');
  expect(typeof list?.args.perPage).toBe('number');
});

it("lists traces from a server that can't report its store's capabilities", async () => {
  const mcp = observabilityExplorerServer({ traceQuery: false, withCapabilities: false });
  await openList(mcp, 'list_traces', {});

  expect(await screen.findByText('weather-agent')).toBeTruthy();
  expect(mcp.calls.some(call => call.tool === 'list_traces')).toBe(true);
});

it("opens the model's log query on the Logs tab and keeps its level until cleared", async () => {
  const mcp = observabilityExplorerServer({ traceQuery: true, logs: true });
  await openList(mcp, 'list_logs', { level: 'error' });

  expect(await screen.findByText('Carrier lookup failed for order 42')).toBeTruthy();
  expect(screen.queryByText('Forecast fetched for Lisbon')).toBeNull();
  expect(screen.getByRole('tab', { name: 'Logs', selected: true })).toBeTruthy();
  for (const call of mcp.calls.filter(call => call.tool === 'list_logs')) expect(call.args.level).toBe('error');

  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));

  expect(await screen.findByText('Forecast fetched for Lisbon')).toBeTruthy();
  expect(mcp.calls.at(-1)).toMatchObject({ tool: 'list_logs' });
  expect(mcp.calls.at(-1)?.args.level).toBeUndefined();
});

it('tells the model the tab, filters, and opened trace on screen, and links each to Studio', async () => {
  const mcp = observabilityExplorerServer({ traceQuery: true });
  const where = { op: 'eq', left: { path: 'entityName' }, right: { literal: 'support-agent' } };
  const contexts: string[] = [];
  const links: string[] = [];
  const bridge = await openList(
    mcp,
    'query_traces',
    { timeRange: lastHour(), where },
    {
      capabilities: { updateModelContext: { text: {} }, openLinks: {} },
      meta: { 'mastra/studioUrl': 'http://studio.test' },
    },
  );
  bridge.onupdatemodelcontext = async ({ content }) => {
    contexts.push(text(content));
    return {};
  };
  bridge.onopenlink = async ({ url }) => {
    links.push(url);
    return {};
  };

  await waitFor(() => expect(contexts.at(-1)).toContain("They're on its Traces tab."), { timeout: 3000 });
  const context = contexts.at(-1)!;
  expect(context).toMatch(/^The user has Mastra's observability explorer open\./);
  expect(context).toContain("The trace list's filters, as Studio URL params: datePreset=custom&dateFrom=");
  // The model's predicate became a chip, so it travels in the URL params rather than as a leftover query.
  expect(context).toMatch(/Studio URL params: [^\n]*support-agent/);
  expect(context).not.toContain("It's also filtered by the query the model opened it with");
  fireEvent.click(screen.getByRole('button', { name: 'Open in Studio' }));
  await waitFor(() =>
    expect(links.at(-1)).toMatch(/^http:\/\/studio\.test\/traces\?datePreset=custom&dateFrom=.*support-agent/),
  );

  // The chip shows the agent's name too; pick the trace row's.
  const names = await screen.findAllByText('support-agent');
  fireEvent.click(names.find(name => !name.closest('button[aria-label="Value: support-agent"]'))!);
  await waitFor(() => expect(contexts.at(-1)).toContain("They're viewing trace trace-2"), { timeout: 3000 });
  fireEvent.click(screen.getByRole('button', { name: 'Open in Studio' }));
  await waitFor(() => expect(links.at(-1)).toBe('http://studio.test/traces?traceId=trace-2'));
});

it("links to Studio only once the conversation's leftover conditions, which Studio can't apply, are cleared", async () => {
  const mcp = observabilityExplorerServer({ traceQuery: true });
  await openList(
    mcp,
    'query_traces',
    { timeRange: lastHour(), textSearch: 'refund' },
    { capabilities: { openLinks: {} }, meta: { 'mastra/studioUrl': 'http://studio.test' } },
  );

  expect(
    await screen.findByText("Also filtered by conditions from the conversation that the filter bar can't show."),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Open in Studio' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));

  expect(await screen.findByRole('button', { name: 'Open in Studio' })).toBeTruthy();
});

it('asks the model about the log open in the side panel', async () => {
  const mcp = observabilityExplorerServer({ traceQuery: true, logs: true });
  const messages: string[] = [];
  const contexts: string[] = [];
  const bridge = await openList(
    mcp,
    'list_logs',
    { level: 'error' },
    {
      capabilities: { message: { text: {} }, updateModelContext: { text: {} } },
    },
  );
  bridge.onmessage = async ({ content }) => {
    messages.push(text(content));
    return {};
  };
  bridge.onupdatemodelcontext = async ({ content }) => {
    contexts.push(text(content));
    return {};
  };

  expect(screen.queryByRole('button', { name: 'Ask about this log' })).toBeNull();
  fireEvent.click(await screen.findByText('Carrier lookup failed for order 42'));
  fireEvent.click(await screen.findByRole('button', { name: 'Ask about this log' }));

  await waitFor(() => expect(messages).toHaveLength(1));
  expect(messages[0]).toMatch(/^Look into this error log from \S+: "Carrier lookup failed for order 42"/);
  await waitFor(() => expect(contexts.at(-1)).toContain('The log open in the side panel'));
  expect(contexts.at(-1)).not.toMatch(/filters, as Studio URL params: [^.]*logId/);
  expect(messages[0]).toMatch(/What caused it\?$/);
});
