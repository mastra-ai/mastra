import { describe, expect, it } from 'vitest';
import { agentExecutionBodySchema } from '../schemas/a2a';
import { resolveRouteValidationError } from '../server-adapter';
import { AGENT_EXECUTION_ROUTE } from './a2a';

const mastra = { getServer: () => undefined, getLogger: () => undefined } as any;

function respond(body: unknown) {
  const result = agentExecutionBodySchema.safeParse(body);
  if (result.success) throw new Error('expected body to be invalid');
  return resolveRouteValidationError(mastra, AGENT_EXECUTION_ROUTE as any, result.error, 'body', body);
}

describe('A2A invalid requests return JSON-RPC errors (#33694)', () => {
  it.each([
    ['unknown method', { jsonrpc: '2.0', id: 1, method: 'nope', params: {} }, -32601, 1],
    ['invalid params', { jsonrpc: '2.0', id: 'req-7', method: 'message/send', params: {} }, -32602, 'req-7'],
    ['missing jsonrpc', { id: 1, method: 'message/send', params: {} }, -32600, 1],
    ['missing method', { jsonrpc: '2.0', id: 2, params: {} }, -32600, 2],
    ['numeric method', { jsonrpc: '2.0', id: 3, method: 5, params: {} }, -32600, 3],
    ['missing id', { jsonrpc: '2.0', method: 'message/send', params: {} }, -32600, null],
    ['non-object body', [], -32600, null],
    // Adapters read an empty or whitespace-only JSON body as no body; it still isn't valid JSON.
    ['empty body', undefined, -32700, null],
  ])('%s', (_name, body, code, id) => {
    expect(respond(body)).toMatchObject({ status: 200, body: { jsonrpc: '2.0', id, error: { code } } });
  });
});
