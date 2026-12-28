import { Mastra } from '@mastra/core/mastra';
import type { ObservabilityReader } from '@mastra/core/observability';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { Observability, TestExporter } from '@mastra/observability';
import { describe, expect, it, vi } from 'vitest';

import { getBuiltinMCPCapabilities } from './capabilities';
import { buildBuiltinMCPTools } from './catalogue';
import { resolveBuiltinMCPConfig } from './config';
import { BUILTIN_MCP_HTTP_ROUTE } from './route';

describe('getBuiltinMCPCapabilities', () => {
  it('looks the observability store up again after a failed lookup instead of hiding its tools until restart', async () => {
    const storage = new InMemoryStore();
    const mastra = new Mastra({ logger: false, storage });
    const getStore = storage.getStore.bind(storage);
    vi.spyOn(storage, 'getStore').mockImplementationOnce(async domain => {
      if (domain === 'observability') throw new Error('connection reset');
      return getStore(domain);
    });

    expect((await getBuiltinMCPCapabilities(mastra)).observability).toBeNull();
    expect((await getBuiltinMCPCapabilities(mastra)).observability).not.toBeNull();
  });

  it('resolves store capabilities once when the lookup succeeds', async () => {
    const storage = new InMemoryStore();
    const mastra = new Mastra({ logger: false, storage });
    const getStore = vi.spyOn(storage, 'getStore');

    await getBuiltinMCPCapabilities(mastra);
    await getBuiltinMCPCapabilities(mastra);
    expect(getStore.mock.calls.filter(([domain]) => domain === 'observability')).toHaveLength(1);
  });

  // The reader answers the observability routes, so it, not the app's own store, says which of their tools work.
  describe('with an observability reader', () => {
    const withReader = (handle: ObservabilityReader['handle']) =>
      new Mastra({
        logger: false,
        storage: new InMemoryStore(),
        observability: new Observability({
          configs: { default: { serviceName: 'mcp-test', exporters: [new TestExporter()] } },
          reader: { handle },
        }),
      });
    const toolNames = async (mastra: Mastra, query = '') =>
      Object.keys(
        await buildBuiltinMCPTools(
          {
            mastra,
            requestContext: new RequestContext(),
            abortSignal: new AbortController().signal,
            mcpRoute: BUILTIN_MCP_HTTP_ROUTE,
            routePrefix: '/api',
            request: new Request('http://localhost/api/mcp'),
          },
          resolveBuiltinMCPConfig(mastra, new Request(`http://localhost/api/mcp${query}`)),
        ),
      );

    it("offers the trace query tool when the reader's capabilities include it", async () => {
      const handle = vi.fn(async (request: Request, context: { path: string }) =>
        request.method === 'GET' && context.path === '/capabilities'
          ? Response.json({ observabilityStorageType: 'Platform', capabilities: { traceQuery: true } })
          : Response.json({}),
      );
      const mastra = withReader(handle);

      expect((await getBuiltinMCPCapabilities(mastra)).observability?.traceQuery).toBe(true);
      expect(await toolNames(mastra)).toContain('query_traces');
    });

    it("leaves the observability tools out when the reader doesn't answer in time", async () => {
      const timeout = new AbortController();
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
      const requests: Request[] = [];
      const mastra = withReader(async request => {
        requests.push(request);
        return new Promise<Response>(() => {});
      });

      try {
        const capabilities = getBuiltinMCPCapabilities(mastra);
        const tools = toolNames(mastra);
        timeout.abort(new DOMException('timed out', 'TimeoutError'));

        expect((await capabilities).observability).toBeNull();
        expect((await tools).filter(name => /trace|span|score|feedback|metric|log|observability/.test(name))).toEqual(
          [],
        );
        expect(requests[0]!.signal.aborted).toBe(true);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it('stops waiting for a capabilities body the reader never finishes', async () => {
      const timeout = new AbortController();
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
      const mastra = withReader(
        async () =>
          new Response(new ReadableStream({ start: controller => controller.enqueue(new TextEncoder().encode('{')) }), {
            headers: { 'content-type': 'application/json' },
          }),
      );

      try {
        const capabilities = getBuiltinMCPCapabilities(mastra);
        await new Promise(resolve => setTimeout(resolve, 10));
        timeout.abort(new DOMException('timed out', 'TimeoutError'));

        expect((await capabilities).observability).toBeNull();
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it('lists the tools of other toolsets without asking the reader', async () => {
      const handle = vi.fn(() => new Promise<Response>(() => {}));
      const mastra = withReader(handle);

      await toolNames(mastra, '?toolsets=agents,workflows,tools,memory');

      expect(handle).not.toHaveBeenCalled();
    });

    it("asks the reader again after it couldn't answer", async () => {
      const handle = vi.fn(async () => Response.json({ error: 'down' }, { status: 500 }));
      const mastra = withReader(handle);

      expect((await getBuiltinMCPCapabilities(mastra)).observability).toBeNull();
      await getBuiltinMCPCapabilities(mastra);
      expect(handle).toHaveBeenCalledTimes(2);
    });
  });
});
