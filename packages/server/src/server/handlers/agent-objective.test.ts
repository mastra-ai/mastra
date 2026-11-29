import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { MASTRA_RESOURCE_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { beforeEach, describe, expect, it } from 'vitest';
import { HTTPException } from '../http-exception';
import {
  CLEAR_AGENT_THREAD_OBJECTIVE_ROUTE,
  GET_AGENT_THREAD_OBJECTIVE_ROUTE,
  SET_AGENT_THREAD_OBJECTIVE_ROUTE,
  UPDATE_AGENT_THREAD_OBJECTIVE_ROUTE,
} from './agents';

describe('agent thread objective routes', () => {
  let mastra: Mastra;
  let memory: MockMemory;

  beforeEach(async () => {
    const storage = new InMemoryStore();
    memory = new MockMemory({ storage });
    const agent = new Agent({
      id: 'coder',
      name: 'coder',
      instructions: 'code',
      model: 'openai/gpt-4o',
      memory,
    });
    mastra = new Mastra({ agents: { coder: agent }, storage, logger: false });
    await memory.createThread({ threadId: 'thread-1', resourceId: 'user-a', title: 'Notes' });
  });

  function context(resourceId?: string) {
    const requestContext = new RequestContext();
    if (resourceId) requestContext.set(MASTRA_RESOURCE_ID_KEY, resourceId);
    return requestContext;
  }

  const base = (requestContext: RequestContext) => ({
    mastra,
    requestContext,
    agentId: 'coder',
    threadId: 'thread-1',
    resourceId: 'user-a',
    abortSignal: new AbortController().signal,
  });

  it('sets, reads, updates and clears the goal of a memory thread', async () => {
    const requestContext = context('user-a');

    const set = await SET_AGENT_THREAD_OBJECTIVE_ROUTE.handler({
      ...base(requestContext),
      objective: 'Ship the release notes',
      maxRuns: 5,
    });
    expect(set.goal).toMatchObject({ objective: 'Ship the release notes', status: 'active', maxRuns: 5, runsUsed: 0 });

    const read = await GET_AGENT_THREAD_OBJECTIVE_ROUTE.handler(base(requestContext));
    expect(read.goal?.id).toBe(set.goal?.id);

    const paused = await UPDATE_AGENT_THREAD_OBJECTIVE_ROUTE.handler({ ...base(requestContext), status: 'paused' });
    expect(paused.goal?.status).toBe('paused');

    await CLEAR_AGENT_THREAD_OBJECTIVE_ROUTE.handler(base(requestContext));
    expect((await GET_AGENT_THREAD_OBJECTIVE_ROUTE.handler(base(requestContext))).goal).toBeUndefined();
  });

  it('reports the default run budget when the goal was set without one', async () => {
    const requestContext = context('user-a');
    const set = await SET_AGENT_THREAD_OBJECTIVE_ROUTE.handler({ ...base(requestContext), objective: 'Reply done' });
    expect(set.goal?.maxRuns).toBe(50);

    const read = await GET_AGENT_THREAD_OBJECTIVE_ROUTE.handler(base(requestContext));
    expect(read.goal?.maxRuns).toBe(50);

    const paused = await UPDATE_AGENT_THREAD_OBJECTIVE_ROUTE.handler({ ...base(requestContext), status: 'paused' });
    expect(paused.goal?.maxRuns).toBe(50);
  });

  it('refuses a goal for a thread that does not exist', async () => {
    const missing = { ...base(context('user-a')), threadId: 'no-such-thread' };
    await expect(SET_AGENT_THREAD_OBJECTIVE_ROUTE.handler({ ...missing, objective: 'Claim it' })).rejects.toMatchObject(
      {
        status: 404,
      },
    );
    await expect(GET_AGENT_THREAD_OBJECTIVE_ROUTE.handler(missing)).rejects.toMatchObject({ status: 404 });
  });

  it('refuses a thread that belongs to another resource', async () => {
    await expect(
      SET_AGENT_THREAD_OBJECTIVE_ROUTE.handler({ ...base(context('user-b')), objective: 'Take over' }),
    ).rejects.toBeInstanceOf(HTTPException);
  });
});
