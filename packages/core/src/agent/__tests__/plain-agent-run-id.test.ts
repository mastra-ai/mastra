/** Plain agents that are started with a `runId` of the caller, on a thread that storage holds. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { createStep, createWorkflow } from '../../workflows';
import { askToPay, Conversation, instances, memory, readAll, SOON, stopServers } from './plain-conversation';

afterEach(stopServers);

const runId = 'run-of-the-caller';
const isTaken = { id: 'AGENT_RUN_ID_ALREADY_CLAIMED' };

/** A start must not wait for the claim of its id, which takes 5 s. */
async function within<T>(work: Promise<T>, ms = 2_500): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`not settled after ${ms} ms`)), ms)),
  ]);
}

it('a workflow step can pass its run id to the agent it calls', async () => {
  const chat = new Conversation();
  const agent = chat.server('A');
  const ask = createStep({
    id: 'ask',
    inputSchema: z.object({}),
    outputSchema: z.object({ text: z.string() }),
    execute: async ({ runId }) => ({ text: (await agent.generate('first', { runId, memory })).text }),
  });
  const workflow = createWorkflow({
    id: 'flow',
    inputSchema: z.object({}),
    outputSchema: z.object({ text: z.string() }),
  })
    .then(ask)
    .commit();
  instances[0]!.addWorkflow(workflow);

  const run = await instances[0]!.getWorkflow('flow').createRun({ runId });
  const result = await within(run.start({ inputData: {} }));

  expect(result).toMatchObject({ status: 'success', result: { text: 'reply to first' } });
  expect(await chat.savedTexts()).toEqual(['first', 'reply to first']);
  expect(await readAll(await agent.stream('next', { memory }))).toBe('reply to next');
});

describe('an approval inside the workflow whose id the reply has', () => {
  /** A step that asks the agent, and approves its tool in the same call or once the workflow is resumed. */
  async function askingWorkflow(suspends: boolean) {
    const chat = new Conversation();
    const agent = chat.server('A');
    const pay = createStep({
      id: 'pay',
      inputSchema: z.object({}),
      outputSchema: z.object({ text: z.string() }),
      resumeSchema: z.object({ approved: z.boolean() }),
      execute: async ({ runId, resumeData, suspend }) => {
        if (!resumeData) await readAll(await agent.stream('pay', { runId, memory }));
        if (!resumeData && suspends) return suspend({});
        return { text: await readAll(await agent.approveToolCall({ runId, toolCallId: 'call-pay', memory })) };
      },
    });
    const schemas = { inputSchema: z.object({}), outputSchema: z.object({ text: z.string() }) };
    const workflow = createWorkflow({ id: 'flow', ...schemas })
      .then(pay)
      .commit();
    instances[0]!.addWorkflow(workflow);
    return { chat, agent, run: await instances[0]!.getWorkflow('flow').createRun({ runId }) };
  }

  it.each(['the same step', 'its resume'] as const)('works in %s', async place => {
    const suspends = place === 'its resume';
    const { chat, agent, run } = await askingWorkflow(suspends);

    let result = await within(run.start({ inputData: {} }));
    if (suspends) {
      expect(result.status).toBe('suspended');
      result = await within(run.resume({ step: 'pay', resumeData: { approved: true } }));
    }

    expect(result).toMatchObject({ status: 'success', result: { text: 'reply to pay' } });
    expect(await chat.savedTexts()).toContain('reply to pay');
    expect(await readAll(await agent.stream('next', { memory }))).toBe('reply to next');
  });

  it("still asks for the claim when the id is the reply's own", async () => {
    const chat = new Conversation();
    const agent = chat.server('A');
    const parked = await askToPay(agent);
    const claims = vi.spyOn(chat.storage.stores.workflows!, 'claimRunOwnership');

    await readAll(await agent.approveToolCall(parked));

    expect(claims.mock.calls.map(([{ runId }]) => runId)).toContain(parked.runId);
  });
});

it('two agents can run with one id at the same time', async () => {
  const chat = new Conversation();
  const a = chat.server('A');
  const b = chat.server('B', { id: 'billing', name: 'billing' });
  const finish = chat.hold('first');
  const first = readAll(await a.stream('first', { runId, memory }));
  await chat.waitUntilAsked('A: first');

  const other = { ...memory, thread: 'other-thread' };
  expect(await within(b.stream('second', { runId, memory: other }).then(readAll))).toBe('reply to second');

  finish();
  expect(await first).toBe('reply to first');
  await expect.poll(() => chat.holder(), SOON).toBeNull();
});

it.each(['its own server', 'another server'] as const)(
  'a second call with the id of a running reply is refused at once on %s',
  async server => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    const finish = chat.hold('first');
    const first = readAll(await a.stream('first', { runId, memory }));
    await chat.waitUntilAsked('A: first');

    const again = (server === 'its own server' ? a : b).stream('first', { runId, memory });
    await expect(within(again)).rejects.toMatchObject(isTaken);

    finish();
    expect(await first).toBe('reply to first');
    expect(chat.calls).toEqual(['A: first']);
  },
);

it('two calls with one id in the same tick make one reply', async () => {
  const chat = new Conversation();
  const agent = chat.server('A');
  const calls = [1, 2].map(() => agent.stream('first', { runId, memory }).then(readAll));

  const outcomes = await within(Promise.allSettled(calls));

  expect(outcomes.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
  expect(outcomes.find(({ status }) => status === 'rejected')).toMatchObject({ reason: isTaken });
  expect(chat.calls).toEqual(['A: first']);
});

it('the id can be used again once the reply ended', async () => {
  const chat = new Conversation();
  const agent = chat.server('A');
  await readAll(await agent.stream('first', { runId, memory }));

  expect(await within(agent.stream('second', { runId, memory }).then(readAll))).toBe('reply to second');
  expect(await chat.savedTexts()).toEqual(['first', 'reply to first', 'second', 'reply to second']);
});
