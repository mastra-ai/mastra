/**
 * @vitest-environment jsdom
 */
import type { Client, Transport } from '@modelcontextprotocol/client';
import type { McpUiHostCapabilities } from '@modelcontextprotocol/ext-apps';
import { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { TraceViewer } from '../apps/trace-viewer/trace-viewer';
import { serveAndConnect } from './greeting-server';
import { traceServer, traceSpans } from './trace-server';

const hosts: Awaited<ReturnType<typeof serveAndConnect>>[] = [];
afterEach(async () => {
  document.documentElement.className = '';
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  await Promise.all(hosts.splice(0).map(host => host.close()));
});

/**
 * Calls `get_trace` on a real MCP server, then renders the app as an iframe would run it, with `window.parent`
 * played by an `AppBridge` that hands the app that result and forwards its tool calls back to the server.
 */
async function openTrace(
  mcp: ReturnType<typeof traceServer>,
  traceId: string,
  hostContext: Record<string, unknown> = {},
  { capabilities = {}, meta }: { capabilities?: McpUiHostCapabilities; meta?: Record<string, unknown> } = {},
) {
  const host = await serveAndConnect(mcp.server);
  hosts.push(host);
  const client: Client = host.client;
  const called = await client.callTool({ name: 'get_trace', arguments: { traceId } });
  const result = meta ? { ...called, _meta: { ...called._meta, ...meta } } : called;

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
    { hostContext },
  );
  bridge.oninitialized = () => void bridge.sendToolResult(result as Parameters<AppBridge['sendToolResult']>[0]);
  await bridge.connect(hostTransport);

  render(<TraceViewer />);
  return bridge;
}

const spanRow = (name: string) => screen.findByLabelText(`View details for span ${name}`);

it("draws the trace's spans on Studio's timeline", async () => {
  const mcp = traceServer();
  await openTrace(mcp, 'trace-1');

  expect(await spanRow("agent run: 'weather-agent'")).toBeTruthy();
  expect(await spanRow("llm: 'gpt-5'")).toBeTruthy();
  expect(await spanRow("tool: 'get-weather'")).toBeTruthy();
  expect(mcp.calls.map(call => call.tool)).toEqual(['get_trace']);
});

it('loads the rest of a trace that get_trace returned in pages', async () => {
  const mcp = traceServer({ pageSize: 1 });
  await openTrace(mcp, 'trace-1');

  expect(await spanRow("tool: 'get-weather'")).toBeTruthy();
  expect(await spanRow("llm: 'gpt-5'")).toBeTruthy();
  expect(mcp.calls.map(call => call.args.offset)).toEqual([undefined, 1, 2]);
});

it('keeps the spans it has and says so when a later page of the trace fails', async () => {
  const mcp = traceServer({ pageSize: 1, failAt: 2 });
  await openTrace(mcp, 'trace-1');

  expect((await screen.findByRole('alert')).textContent).toContain(
    "Showing the first 2 of 3 spans; couldn't load the rest.",
  );
  expect(await spanRow("llm: 'gpt-5'")).toBeTruthy();
});

it('says so when a later page of the trace comes back empty', async () => {
  const mcp = traceServer({ pageSize: 1, emptyAt: 2 });
  await openTrace(mcp, 'trace-1');

  expect((await screen.findByRole('alert')).textContent).toContain(
    "Showing the first 2 of 3 spans; couldn't load the rest.",
  );
});

it("loads a picked span's details through get_span", async () => {
  const mcp = traceServer();
  await openTrace(mcp, 'trace-1');

  fireEvent.click(await spanRow("tool: 'get-weather'"));

  // The panel shows the span `get_span` returned, with its recorded input and output.
  expect(await screen.findByText('Parent span')).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: 'Output' }));
  await waitFor(() => expect(document.body.textContent).toContain('Sunny, 24°C'));
  expect(mcp.calls.at(-1)).toEqual({ tool: 'get_span', args: { traceId: 'trace-1', spanId: 'tool' } });
});

it("says so when a picked span's details fail to load", async () => {
  const mcp = traceServer({ spans: 'failing' });
  await openTrace(mcp, 'trace-1');

  fireEvent.click(await spanRow("tool: 'get-weather'"));

  expect(await screen.findByText('Failed to load span')).toBeTruthy();
  expect(screen.queryByRole('status', { name: 'Loading span details' })).toBeNull();
});

it('says the picked span was not found when get_span returns none', async () => {
  const mcp = traceServer({ spans: 'missing' });
  await openTrace(mcp, 'trace-1');

  fireEvent.click(await spanRow("tool: 'get-weather'"));

  expect(await screen.findByText('Span not found.')).toBeTruthy();
});

it('shows a span picked again at once, from the details it already loaded', async () => {
  await openTrace(traceServer(), 'trace-1');
  fireEvent.click(await spanRow("tool: 'get-weather'"));
  expect(await screen.findByText('Parent span')).toBeTruthy();

  // A second click on the open span closes it; a third opens it again.
  fireEvent.click(await spanRow("tool: 'get-weather'"));
  await waitFor(() => expect(screen.queryByText('Parent span')).toBeNull());
  fireEvent.click(await spanRow("tool: 'get-weather'"));

  expect(screen.getByText('Parent span')).toBeTruthy();
  expect(screen.queryByRole('status', { name: 'Loading span details' })).toBeNull();
});

it('keeps the rows the user collapsed when the rest of the trace arrives', async () => {
  let release!: () => void;
  const mcp = traceServer({ pageSize: 2, pagesHeld: new Promise<void>(resolve => (release = resolve)) });
  await openTrace(mcp, 'trace-1');
  expect(await spanRow("llm: 'gpt-5'")).toBeTruthy();

  fireEvent.click(await screen.findByRole('button', { name: 'Collapse children (1)' }));
  await waitFor(() => expect(screen.queryByLabelText("View details for span llm: 'gpt-5'")).toBeNull());

  release();

  // The root now counts the late span among its children, and stays collapsed.
  expect(await screen.findByRole('button', { name: 'Expand children (2)' })).toBeTruthy();
  expect(screen.queryByLabelText("View details for span llm: 'gpt-5'")).toBeNull();
  expect(screen.queryByLabelText("View details for span tool: 'get-weather'")).toBeNull();
});

it('says so when get_trace failed', async () => {
  await openTrace(traceServer(), 'missing');

  expect(await screen.findByText('The trace could not be loaded.')).toBeTruthy();
});

it('shows a trace that arrives after one that failed', async () => {
  const bridge = await openTrace(traceServer(), 'missing');
  expect(await screen.findByText('The trace could not be loaded.')).toBeTruthy();

  const loaded = await hosts.at(-1)!.client.callTool({ name: 'get_trace', arguments: { traceId: 'trace-1' } });
  await bridge.sendToolResult(loaded as Parameters<AppBridge['sendToolResult']>[0]);

  expect(await spanRow("tool: 'get-weather'")).toBeTruthy();
  expect(screen.queryByText('The trace could not be loaded.')).toBeNull();
});

it('closes the picked span when the host sends another trace', async () => {
  const mcp = traceServer();
  const bridge = await openTrace(mcp, 'trace-1');
  fireEvent.click(await spanRow("tool: 'get-weather'"));
  expect(await screen.findByText('Parent span')).toBeTruthy();

  // The next trace reuses the span ids, so a kept selection would load trace-2's "tool" span unasked.
  const next = traceSpans.map(span => ({ ...span, traceId: 'trace-2' }));
  await bridge.sendToolResult({
    content: [{ type: 'text', text: JSON.stringify({ traceId: 'trace-2', spanCount: next.length, spans: next }) }],
  });

  await waitFor(() => expect(screen.queryByText('Parent span')).toBeNull());
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(screen.queryByText('Parent span')).toBeNull();
  expect(mcp.calls.filter(call => call.tool === 'get_span' && call.args.traceId === 'trace-2')).toEqual([]);
});

it("keeps a newer trace when the rest of an older one's pages arrive after it", async () => {
  let release!: () => void;
  const mcp = traceServer({ pageSize: 1, pagesHeld: new Promise<void>(resolve => (release = resolve)) });
  const bridge = await openTrace(mcp, 'trace-1');
  expect(await spanRow("agent run: 'weather-agent'")).toBeTruthy();

  const newer = { ...traceSpans[0]!, traceId: 'trace-2', name: "agent run: 'support-agent'" };
  await bridge.sendToolResult({
    content: [{ type: 'text', text: JSON.stringify({ traceId: 'trace-2', spanCount: 1, spans: [newer] }) }],
  });
  expect(await spanRow("agent run: 'support-agent'")).toBeTruthy();

  release();
  await waitFor(() => expect(mcp.calls.map(call => call.args.offset)).toEqual([undefined, 1, 2]));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(screen.queryByLabelText("View details for span llm: 'gpt-5'")).toBeNull();
  expect(await spanRow("agent run: 'support-agent'")).toBeTruthy();
});

it('shows a later delivery of the same trace, and loads its later pages again', async () => {
  const mcp = traceServer({ pageSize: 1 });
  const bridge = await openTrace(mcp, 'trace-1');
  expect(await spanRow("tool: 'get-weather'")).toBeTruthy();
  const callsBefore = mcp.calls.length;

  // The host hands the same trace again, its root renamed since: the cached later pages must not hide it.
  const renamed = { ...traceSpans[0]!, name: "agent run: 'weather-agent' (retried)" };
  await bridge.sendToolResult({
    content: [
      {
        type: 'text',
        text: JSON.stringify({ traceId: 'trace-1', spanCount: traceSpans.length, spans: [renamed], nextOffset: 1 }),
      },
    ],
  });

  expect(await spanRow("agent run: 'weather-agent' (retried)")).toBeTruthy();
  expect(screen.queryByLabelText("View details for span agent run: 'weather-agent'")).toBeNull();
  await waitFor(() => expect(mcp.calls.slice(callsBefore).map(call => call.args.offset)).toEqual([1, 2]));
  expect(await spanRow("tool: 'get-weather'")).toBeTruthy();
});

it('keeps the loaded rows while a later delivery of the same trace reloads its pages', async () => {
  let held: Promise<void> | undefined;
  let release = () => {};
  const mcp = traceServer({ pageSize: 1, pagesHeld: () => held });
  const bridge = await openTrace(mcp, 'trace-1');
  expect(await spanRow("tool: 'get-weather'")).toBeTruthy();

  held = new Promise<void>(resolve => (release = resolve));
  const renamed = { ...traceSpans[0]!, name: "agent run: 'weather-agent' (retried)" };
  await bridge.sendToolResult({
    content: [
      {
        type: 'text',
        text: JSON.stringify({ traceId: 'trace-1', spanCount: traceSpans.length, spans: [renamed], nextOffset: 1 }),
      },
    ],
  });

  // The new first page shows over the rows already loaded while the later pages are held.
  expect(await spanRow("agent run: 'weather-agent' (retried)")).toBeTruthy();
  expect(screen.getByLabelText("View details for span tool: 'get-weather'")).toBeTruthy();
  release();
  await waitFor(() => expect(mcp.calls.filter(call => call.args.offset === 2)).toHaveLength(2));
  expect(await spanRow("tool: 'get-weather'")).toBeTruthy();
});

it('drops the spans a later delivery no longer holds when it arrives as one complete page', async () => {
  const mcp = traceServer({ pageSize: 1 });
  const bridge = await openTrace(mcp, 'trace-1');
  expect(await spanRow("tool: 'get-weather'")).toBeTruthy();

  // The host hands the same trace again, whole on one page and without its tool span.
  const [root, llm] = traceSpans;
  await bridge.sendToolResult({
    content: [{ type: 'text', text: JSON.stringify({ traceId: 'trace-1', spanCount: 2, spans: [root, llm] }) }],
  });

  await waitFor(() => expect(screen.queryByLabelText("View details for span tool: 'get-weather'")).toBeNull());
  expect(await spanRow("llm: 'gpt-5'")).toBeTruthy();
});

it('reloads the open span when the same trace is handed again', async () => {
  const mcp = traceServer();
  const bridge = await openTrace(mcp, 'trace-1');
  fireEvent.click(await spanRow("tool: 'get-weather'"));
  expect(await screen.findByText('Parent span')).toBeTruthy();

  await bridge.sendToolResult({
    content: [
      { type: 'text', text: JSON.stringify({ traceId: 'trace-1', spanCount: traceSpans.length, spans: traceSpans }) },
    ],
  });

  await waitFor(() => expect(mcp.calls.filter(call => call.tool === 'get_span')).toHaveLength(2));
  expect(await screen.findByText('Parent span')).toBeTruthy();
});

it("keeps the open span's details on screen while a later delivery of the same trace reloads them", async () => {
  let release = () => {};
  const held = new Promise<void>(resolve => (release = resolve));
  const mcp = traceServer({
    // Only the reload waits, so the first details land before the host hands the trace again.
    spansHeld: () => (mcp.calls.filter(call => call.tool === 'get_span').length > 1 ? held : undefined),
  });
  const bridge = await openTrace(mcp, 'trace-1');
  fireEvent.click(await spanRow("tool: 'get-weather'"));
  expect(await screen.findByText('Parent span')).toBeTruthy();

  await bridge.sendToolResult({
    content: [
      { type: 'text', text: JSON.stringify({ traceId: 'trace-1', spanCount: traceSpans.length, spans: traceSpans }) },
    ],
  });
  await waitFor(() => expect(mcp.calls.filter(call => call.tool === 'get_span')).toHaveLength(2));

  expect(screen.queryByRole('status', { name: 'Loading span details' })).toBeNull();
  expect(screen.getByText('Parent span')).toBeTruthy();
  release();
});

it('tells the model how many spans loaded when a later page of the trace fails', async () => {
  const contexts: string[] = [];
  const bridge = await openTrace(
    traceServer({ pageSize: 1, failAt: 2 }),
    'trace-1',
    {},
    {
      capabilities: { updateModelContext: { text: {} } },
    },
  );
  bridge.onupdatemodelcontext = async ({ content }) => {
    contexts.push(content?.map(block => (block.type === 'text' ? block.text : '')).join('') ?? '');
    return {};
  };

  await waitFor(() => expect(contexts.at(-1)).toContain('2 of its 3 spans loaded'), { timeout: 3000 });
});

it("follows the host's theme", async () => {
  await openTrace(traceServer(), 'trace-1', { theme: 'light' });

  await waitFor(() => expect(document.documentElement.classList.contains('light')).toBe(true));
});

it('tells the model which trace and span are open, when the host takes context updates', async () => {
  const contexts: string[] = [];
  const bridge = await openTrace(traceServer(), 'trace-1', {}, { capabilities: { updateModelContext: { text: {} } } });
  bridge.onupdatemodelcontext = async ({ content }) => {
    contexts.push(content?.map(block => (block.type === 'text' ? block.text : '')).join('') ?? '');
    return {};
  };

  await waitFor(() => expect(contexts.at(-1)).toContain("They're viewing trace trace-1"), { timeout: 3000 });
  expect(contexts.at(-1)).toContain(
    `whose root is agent_run "agent run: 'weather-agent'" (span root), succeeded, took 6000ms`,
  );
  expect(contexts.at(-1)).toContain('It has 3 spans.');

  fireEvent.click(await spanRow("tool: 'get-weather'"));
  await waitFor(
    () =>
      expect(contexts.at(-1)).toContain(
        `The span open beside it is tool_call "tool: 'get-weather'" (span tool), succeeded, took 2000ms.`,
      ),
    { timeout: 3000 },
  );
});

it('asks the model about the trace, then the picked span, as a user message', async () => {
  const messages: string[] = [];
  const bridge = await openTrace(traceServer(), 'trace-1', {}, { capabilities: { message: { text: {} } } });
  bridge.onmessage = async ({ content }) => {
    messages.push(content.map(block => (block.type === 'text' ? block.text : '')).join(''));
    return {};
  };

  fireEvent.click(await screen.findByRole('button', { name: 'Ask about this trace' }));
  await waitFor(() => expect(messages).toEqual(['Look into trace trace-1. Summarize what happened.']));

  fireEvent.click(await spanRow("tool: 'get-weather'"));
  fireEvent.click(await screen.findByRole('button', { name: 'Ask about this span' }));
  await waitFor(() =>
    expect(messages.at(-1)).toBe(
      `Look into the tool_call "tool: 'get-weather'" (span tool), succeeded, took 2000ms in trace trace-1. What did it do?`,
    ),
  );
});

it("opens the trace, and then the picked span, in Studio at the server's Studio URL", async () => {
  const links: string[] = [];
  const bridge = await openTrace(
    traceServer(),
    'trace-1',
    {},
    { capabilities: { openLinks: {} }, meta: { 'mastra/studioUrl': 'http://studio.test/' } },
  );
  bridge.onopenlink = async ({ url }) => {
    links.push(url);
    return {};
  };

  fireEvent.click(await screen.findByRole('button', { name: 'Open in Studio' }));
  await waitFor(() => expect(links).toEqual(['http://studio.test/traces?traceId=trace-1']));

  fireEvent.click(await spanRow("tool: 'get-weather'"));
  fireEvent.click(screen.getByRole('button', { name: 'Open in Studio' }));
  await waitFor(() => expect(links.at(-1)).toBe('http://studio.test/traces?traceId=trace-1&spanId=tool'));
});

it('goes fullscreen and back when the host offers it', async () => {
  const bridge = await openTrace(traceServer(), 'trace-1', {
    displayMode: 'inline',
    availableDisplayModes: ['inline', 'fullscreen'],
  });
  const requested: string[] = [];
  bridge.onrequestdisplaymode = async ({ mode }) => {
    requested.push(mode);
    bridge.setHostContext({ displayMode: mode, availableDisplayModes: ['inline', 'fullscreen'] });
    return { mode };
  };

  fireEvent.click(await screen.findByRole('button', { name: 'Fullscreen' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Exit fullscreen' }));
  await waitFor(() => expect(requested).toEqual(['fullscreen', 'inline']));
  expect(await screen.findByRole('button', { name: 'Fullscreen' })).toBeTruthy();
});

it('follows the display mode a host answers with, when it sends no context change', async () => {
  const bridge = await openTrace(traceServer(), 'trace-1', {
    displayMode: 'inline',
    availableDisplayModes: ['inline', 'fullscreen'],
  });
  bridge.onrequestdisplaymode = async ({ mode }) => ({ mode });

  fireEvent.click(await screen.findByRole('button', { name: 'Fullscreen' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Exit fullscreen' }));
  expect(await screen.findByRole('button', { name: 'Fullscreen' })).toBeTruthy();
});

it("offers no host actions the host doesn't support, or a Studio link without a Studio URL", async () => {
  await openTrace(traceServer(), 'trace-1', {}, { capabilities: { openLinks: {} } });

  expect(await spanRow("tool: 'get-weather'")).toBeTruthy();
  for (const name of ['Ask about this trace', 'Open in Studio', 'Fullscreen']) {
    expect(screen.queryByRole('button', { name })).toBeNull();
  }
});
