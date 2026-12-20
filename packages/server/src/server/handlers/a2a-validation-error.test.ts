import { describe, expect, it } from 'vitest';
import { agentExecutionBodySchema } from '../schemas/a2a';
import { resolveRouteValidationError } from '../server-adapter';
import { AGENT_EXECUTION_ROUTE } from './a2a';

const mastra = { getServer: () => undefined, getLogger: () => undefined } as any;

function respond(body: unknown) {
  const result = agentExecutionBodySchema.safeParse(body);
  if (result.success) throw new Error('expected body to be invalid');
  return resolveRouteValidationError(mastra, AGENT_EXECUTION_ROUTE as any, result.error, 'body');
}

describe('A2A invalid requests return JSON-RPC errors (#33694)', () => {
  it.each([
    ['unknown method', { jsonrpc: '2.0', id: 1, method: 'nope', params: {} }, -32601],
    ['invalid params', { jsonrpc: '2.0', id: 1, method: 'message/send', params: {} }, -32602],
    ['missing jsonrpc', { id: 1, method: 'message/send', params: {} }, -32600],
    ['non-object body', [], -32600],
  ])('%s', (_name, body, code) => {
    expect(respond(body)).toMatchObject({ status: 200, body: { jsonrpc: '2.0', id: null, error: { code } } });
  });
});
