import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MastraModule } from '../index';

describe('A2A validation errors (#33694)', () => {
  let app: INestApplication;
  let url: string;

  beforeAll(async () => {
    const agent = new Agent({ id: 'test-agent', name: 'test-agent', instructions: 'Greet', model: 'openai/gpt-4o' });
    const moduleRef = await Test.createTestingModule({
      imports: [MastraModule.register({ mastra: new Mastra({ agents: { 'test-agent': agent }, logger: false }) })],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false, bodyParser: false });
    await app.listen(0, '127.0.0.1');
    url = `${await app.getUrl()}/api/a2a/test-agent`;
  });

  afterAll(() => app.close());

  it.each([
    ['an unknown method', '{"jsonrpc":"2.0","id":7,"method":"Nope","params":{}}', 7, -32601],
    ['invalid params', '{"jsonrpc":"2.0","id":"a","method":"message/send","params":{}}', 'a', -32602],
    ['an invalid request object', '{"id":7,"method":"message/send","params":{}}', 7, -32600],
    ['malformed JSON', '{"jsonrpc":"2.0","id":1,', null, -32700],
    ['an empty body', '', null, -32700],
    ['an empty object', '{}', null, -32600],
  ])('answers %s with the matching JSON-RPC error', async (_name, body, id, code) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });

    expect({ status: response.status, body: await response.json() }).toMatchObject({
      status: 200,
      body: { jsonrpc: '2.0', id, error: { code } },
    });
  });
});
