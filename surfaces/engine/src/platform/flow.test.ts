import { afterEach, describe, expect, it } from 'vitest';

import { PlatformFlow } from './flow';
import type { PlatformStep } from './flow';
import { FakeAuth, testCredentials } from './testing';

const flows: PlatformFlow[] = [];
afterEach(() => {
  for (const flow of flows.splice(0)) flow.dispose();
});

function start(saved = testCredentials as typeof testCredentials | null) {
  const auth = new FakeAuth(saved);
  const flow = new PlatformFlow(auth);
  const seen: PlatformStep['name'][] = [];
  flow.subscribe(step => seen.push(step.name));
  flows.push(flow);
  return { auth, flow, seen };
}

function at<N extends PlatformStep['name']>(flow: PlatformFlow, name: N) {
  expect(flow.step.name).toBe(name);
  return flow.step as Extract<PlatformStep, { name: N }>;
}

describe('PlatformFlow', () => {
  it('signs in from home when there are no saved credentials, then lists projects', async () => {
    const { auth, flow, seen } = start(null);
    await flow.start();
    expect(at(flow, 'home').saved).toBeNull();

    await flow.enter();
    expect(auth.loginCount).toBe(1);
    expect(seen).toContain('sign-in');
    expect(at(flow, 'projects').projects.map(p => p.name)).toEqual(['Support Agents', 'Classifier Live']);
  });

  it('reuses saved credentials unless switching accounts', async () => {
    const { auth, flow } = start();
    await flow.start();
    await flow.enter();
    expect(auth.loginCount).toBe(0);
    at(flow, 'projects');

    const other = start();
    await other.flow.start();
    await other.flow.enter({ switchAccount: true });
    expect(other.auth.loginCount).toBe(1);
  });

  it('opening an agent resumes its latest thread', async () => {
    const { auth, flow } = start();
    await flow.start();
    await flow.enter();
    await flow.pickProject(at(flow, 'projects').projects[0]!);
    expect(at(flow, 'agents').agents).toEqual([{ id: 'agent-1', name: 'Billing Bot' }]);

    await flow.pickAgent('agent-1');
    const chat = at(flow, 'chat');
    expect(chat.session.threadId).toBe('thread-new');
    expect(chat.conversation.agent.name).toBe('Billing Bot');
    expect(auth.server.subscribed).toContain('thread-new');
  });

  it('lists threads from chat and closes the old session when switching', async () => {
    const { flow } = start();
    await flow.start();
    await flow.enter();
    await flow.pickProject(at(flow, 'projects').projects[0]!);
    await flow.pickAgent('agent-1');
    const first = at(flow, 'chat').session;

    await flow.showThreads();
    const { conversation, threads } = at(flow, 'threads');
    expect(threads.map(t => t.id)).toEqual(['thread-new', 'thread-old']);

    await flow.openThread(conversation, 'thread-old');
    expect(at(flow, 'chat').session.threadId).toBe('thread-old');
    expect(at(flow, 'chat').session).not.toBe(first);

    await flow.showThreads();
    await flow.back();
    at(flow, 'agents');
  });

  it('creates a managed-agents project, then walks a new agent through name and instructions', async () => {
    const { auth, flow } = start();
    await flow.start();
    await flow.enter();
    await flow.pickProject('new');
    at(flow, 'new-project');

    await flow.createProject('Kitchen');
    expect(auth.server.created).toEqual([{ name: 'Kitchen' }]);
    expect(auth.server.agentsSetUp).toEqual(['p3']);
    const empty = at(flow, 'new-agent');
    expect(empty.hasAgents).toBe(false);
    expect(empty.agentName).toBeUndefined();

    await flow.submitAgent('Cheef');
    expect(at(flow, 'new-agent').agentName).toBe('Cheef');
    await flow.back();
    expect(at(flow, 'new-agent').agentName).toBeUndefined();
    await flow.submitAgent('Cheef');
    await flow.submitAgent('Plan dinners.');

    expect(auth.server.createdAgents).toEqual([{ projectId: 'p3', name: 'Cheef', instructions: 'Plan dinners.' }]);
    expect(at(flow, 'chat').conversation.agent.name).toBe('Cheef');
  });

  it('back from a project with no agents returns to the project list', async () => {
    const { flow } = start();
    await flow.start();
    await flow.enter();
    await flow.pickProject(at(flow, 'projects').projects[1]!);
    expect(at(flow, 'new-agent').hasAgents).toBe(false);
    await flow.back();
    at(flow, 'projects');
  });

  it('surfaces failures as an error step', async () => {
    const { flow } = start();
    await flow.start();
    await flow.enter();
    await flow.pickProject(at(flow, 'projects').projects[0]!);
    await flow.pickAgent('agent-404');
    expect(at(flow, 'error').message).toMatch(/404/);
  });
});
