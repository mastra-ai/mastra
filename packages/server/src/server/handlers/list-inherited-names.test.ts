import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it } from 'vitest';

import { LIST_AGENTS_LIGHT_ROUTE, LIST_AGENTS_ROUTE } from './agents';
import { LIST_PROCESSORS_ROUTE } from './processors';
import { createTestServerContext } from './test-utils';
import { LIST_TOOLS_ROUTE } from './tools';

describe.each(['__proto__', 'toString', 'constructor'])('list endpoints with an entry named %s', name => {
  const createMastra = () => {
    const mastra = new Mastra({ logger: false });
    mastra.addAgent(new Agent({ id: name, name: 'Agent', instructions: 'test', model: 'openai/gpt-4o' }), name);
    mastra.addTool(createTool({ id: name, description: 'Tool', execute: async () => ({}) }), name);
    mastra.addProcessor({ id: name, processInput: async ({ messages }) => messages }, name);
    return mastra;
  };

  it.each([
    ['agents', LIST_AGENTS_ROUTE],
    ['light agents', LIST_AGENTS_LIGHT_ROUTE],
    ['tools', LIST_TOOLS_ROUTE],
    ['processors', LIST_PROCESSORS_ROUTE],
  ])('includes it in the %s response', async (_label, route) => {
    const result = await route.handler({
      ...createTestServerContext({ mastra: createMastra() }),
      requestContext: new RequestContext(),
    } as any);

    const body = JSON.parse(JSON.stringify(result));
    expect(Object.keys(body)).toContain(name);
    expect(Object.getOwnPropertyDescriptor(body, name)?.value).toMatchObject({ id: name });
  });
});
