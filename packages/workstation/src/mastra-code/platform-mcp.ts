import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { MastraProject } from '@mastra/platform';

/** The MCP server name Mastra Code knows the Platform by; its tools are `mastra-platform_<tool>`. */
export const PLATFORM_MCP_SERVER = 'mastra-platform';

// Only what the MCP transport needs crosses the relay, in either direction.
const requestHeaders = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'];
const responseHeaders = ['content-type', 'mcp-session-id', 'cache-control'];

/**
 * The Platform tools Mastra Code is offered: what the Workstation's own tools don't already do.
 * The whole set is over 300k characters of schemas, more than many models' context, and repeats
 * the Workstation's agent, trace, memory and connection tools; billing, tokens and project
 * management stay out on purpose.
 */
export const PLATFORM_MCP_TOOLS = new Set([
  // Observability: queries and aggregates over many traces, logs, scores, metrics and dashboards.
  'discover_observability',
  'query_traces',
  'aggregate_traces',
  'query_spans',
  'aggregate_spans',
  'get_trace_query_fields',
  'get_trace_query_values',
  'list_logs',
  'analyze_scores',
  'analyze_metrics',
  'list_metric_names',
  'list_dashboards',
  'get_dashboard',
  // Knowledge: reading and writing pages, beyond the Workstation's search.
  'list_knowledge_instances',
  'knowledge_tree',
  'knowledge_read',
  'knowledge_links',
  'knowledge_activity',
  'knowledge_note',
  'knowledge_pin',
  'write_knowledge_page',
  // Deploys.
  'list_deploys',
  'get_deploy',
]);

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: string };
  result?: { tools?: { name: string }[] };
}

function parse(text: string | undefined): RpcMessage | undefined {
  if (!text) return undefined;
  try {
    const message = JSON.parse(text) as unknown;
    return message && typeof message === 'object' && !Array.isArray(message) ? (message as RpcMessage) : undefined;
  } catch {
    return undefined;
  }
}

/** Leaves only {@link PLATFORM_MCP_TOOLS} in a tools/list reply, sent as JSON or as server-sent events. */
function offered(text: string): string {
  const filter = (json: string) => {
    const message = parse(json);
    if (!message?.result?.tools) return json;
    message.result.tools = message.result.tools.filter(tool => PLATFORM_MCP_TOOLS.has(tool.name));
    return JSON.stringify(message);
  };
  if (!/^(event|data|id):/m.test(text)) return filter(text);
  return text.replace(/^data: (.*)$/gm, (_, json: string) => `data: ${filter(json)}`);
}

async function body(request: IncomingMessage): Promise<string | undefined> {
  if (request.method === 'GET' || request.method === 'HEAD') return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  // MCP messages are JSON text.
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * A loopback relay to the Platform's hosted MCP server, for Mastra Code. The Workstation's sign-in
 * lasts minutes and is renewed as it goes, and an MCP server config only takes fixed headers, so
 * Mastra Code talks to this address instead and every request goes out with the project client's
 * current credentials. The address carries a random path that nothing else on the machine knows;
 * anything else gets a 404, and it listens on 127.0.0.1 only.
 */
export async function startPlatformMcpRelay(project: MastraProject): Promise<{ url: string; close(): Promise<void> }> {
  const path = `/${randomUUID()}`;
  const server = createServer(async (request, response) => {
    if (new URL(request.url ?? '/', 'http://relay').pathname !== path) {
      response.writeHead(404).end();
      return;
    }
    const abort = new AbortController();
    response.on('close', () => abort.abort());
    try {
      const headers = new Headers();
      for (const name of requestHeaders) {
        const value = request.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      const text = await body(request);
      const message = parse(text);
      if (message?.method === 'tools/call' && !PLATFORM_MCP_TOOLS.has(message.params?.name ?? '')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id ?? null,
            error: { code: -32602, message: `Unknown tool: ${message.params?.name}` },
          }),
        );
        return;
      }
      const upstream = await project.requestMcp({
        method: request.method ?? 'POST',
        headers,
        body: text,
        signal: abort.signal,
      });
      const out: Record<string, string> = {};
      for (const name of responseHeaders) {
        const value = upstream.headers.get(name);
        if (value) out[name] = value;
      }
      response.writeHead(upstream.status, out);
      // A tools/list reply is small and finite, so it's read whole and trimmed to the offered tools.
      if (message?.method === 'tools/list' && upstream.ok) response.end(offered(await upstream.text()));
      else if (!upstream.body) response.end();
      else Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream).pipe(response);
    } catch (error) {
      if (abort.signal.aborted) return;
      if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ error: `The Platform MCP server couldn't be reached: ${(error as Error).message}` }),
      );
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  // Never what keeps the process running.
  server.unref();
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${path}`,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
