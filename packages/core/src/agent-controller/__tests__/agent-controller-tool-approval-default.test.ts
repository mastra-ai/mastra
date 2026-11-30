import { createOpenAI } from '@ai-sdk/openai-v5';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

import { Agent } from '../../agent';
import { agentThreadStreamRuntime } from '../../agent/thread-stream-runtime';
import { useLoopScenarioAimock } from '../../loop/test-utils/aimock/aimock-scenario';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { AgentController } from '../agent-controller';
import { createMockWorkspace } from '../test-utils';
import type { AgentControllerEvent, PermissionPolicy } from '../types';

const getMock = useLoopScenarioAimock();

async function runSessionTool(requireApproval: boolean, defaultToolApprovalPolicy: PermissionPolicy = 'allow') {
  const llm = getMock();
  llm.on(
    { endpoint: 'chat', predicate: req => req.messages.some(message => message.role === 'tool') },
    { content: 'done' },
  );
  llm.on({ endpoint: 'chat' }, { toolCalls: [{ id: 'call-1', name: 'lookup', arguments: { q: 'x' } }] });

  const executed: string[] = [];
  const lookup = createTool({
    id: 'lookup',
    description: 'look something up',
    inputSchema: z.object({ q: z.string() }),
    requireApproval,
    execute: async () => {
      executed.push('lookup');
      return { found: true };
    },
  });
  const agent = new Agent({
    id: 'approval-default-agent',
    name: 'approval-default-agent',
    instructions: 'Use lookup once.',
    model: createOpenAI({ apiKey: 'aimock', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` })('gpt-4o-mini'),
    tools: { lookup },
  });
  const controller = new AgentController({
    workspace: createMockWorkspace(),
    id: 'approval-default-controller',
    storage: new InMemoryStore(),
    memory: new MockMemory({ storage: new InMemoryStore() }),
    defaultToolApprovalPolicy,
    modes: [{ id: 'default', name: 'Default', default: true, agent, defaultModelId: 'mock-model' }],
  });
  await controller.init();
  const session = await controller.createSession({
    id: 'approval-default-session',
    ownerId: 'owner',
    resourceId: 'user',
    threadId: 'approval-default-thread',
  });
  await controller.getMastra()?.startWorkers();

  const events: AgentControllerEvent[] = [];
  session.subscribe(event => {
    events.push(event);
  });
  const sent = session.sendMessage({ content: 'Use lookup.' });

  return { session, sent, events, executed };
}

afterEach(() => {
  vi.restoreAllMocks();
  agentThreadStreamRuntime.resetForTests();
});

describe('AgentController default tool approval policy', () => {
  it('keeps a tool-declared approval requirement when the controller default is allow', async () => {
    const env = await runSessionTool(true);

    await vi.waitFor(() =>
      expect(env.events.some(event => event.type === 'tool_approval_required' && event.toolCallId === 'call-1')).toBe(
        true,
      ),
    );
    expect(env.executed).toEqual([]);

    expect(env.session.respondToToolApproval({ toolCallId: 'call-1', decision: 'approve' })).toEqual({
      accepted: true,
    });
    await env.sent;
    expect(env.executed).toEqual(['lookup']);
  }, 30_000);

  it('allows a tool without an approval requirement when the controller default is allow', async () => {
    const env = await runSessionTool(false);

    await env.sent;
    expect(env.executed).toEqual(['lookup']);
    expect(env.events.some(event => event.type === 'tool_approval_required')).toBe(false);
  }, 30_000);

  it('denies a tool when the controller default is deny', async () => {
    const env = await runSessionTool(false, 'deny');

    await env.sent;
    expect(env.executed).toEqual([]);
    expect(env.events.some(event => event.type === 'tool_approval_required')).toBe(false);
  }, 30_000);
});
