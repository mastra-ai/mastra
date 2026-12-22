/**
 * AIMock Scenario: a follow-up delivered into a run that then stops (#33381)
 *
 * A user sends a follow-up while the agent is working. The run drains it into
 * the transcript, but `stopWhen`, an `onIterationComplete` hook returning
 * `{ continue: false }`, or the `maxSteps` budget ends the run before any model
 * request sees it. The follow-up must still be answered: the run hands it back
 * to the thread runtime, which answers it in the next turn. It must be saved
 * once, and the next request must contain it once.
 */

import { stepCountIs } from '@internal/ai-sdk-v5';
import { expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { MockMemory } from '../../../../memory/mock';
import { createTool } from '../../../../tools';
import { runLoopScenario, useLoopScenarioAimock, describeForAllEngines, createSharedAgent } from '../aimock-scenario';

const FOLLOW_UP = 'follow-up sent while working';

function requestText(request: any): string {
  return JSON.stringify(request?.body?.messages ?? request?.body ?? {});
}

const stopPaths = [
  ['stopWhen', { stopWhen: stepCountIs(1) }],
  ['onIterationComplete continue:false', { onIterationComplete: () => ({ continue: false }) }],
  ['maxSteps: 1', { maxSteps: 1 }],
] as const;

describeForAllEngines('AIMock scenario: follow-up delivered into a run that then stops', engine => {
  const getMock = useLoopScenarioAimock();
  // Known bug on the evented engines: the follow-up is still never answered.
  // Their runs drain signals through the store-backed path, which the queue
  // handoff does not cover; the exact cause is not yet investigated.
  const itOnQueuedSignals = engine === 'evented' || engine === 'native-evented' ? it.fails : it;

  itOnQueuedSignals.each(stopPaths)(
    'answers the follow-up in the next turn when %s ends the run',
    async (_name, stopOptions) => {
      const threadId = `follow-up-after-stop-${engine}`;
      const resourceId = 'follow-up-after-stop-user';
      const accepted: any[] = [];

      let signalAgent: any;
      const doWork = createTool({
        id: 'do_work',
        description: 'Performs work; the user sends a follow-up while it runs',
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        execute: async () => {
          const result = signalAgent.sendSignal(
            { type: 'user-message', contents: FOLLOW_UP },
            { resourceId, threadId },
          );
          accepted.push(await result.accepted);
          return { ok: true };
        },
      });

      const memory = new MockMemory();
      const shared = await createSharedAgent(getMock(), { tools: { do_work: doWork }, memory, engine });
      signalAgent = shared.agent;

      await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Please do the work.',
        sharedAgent: shared,
        memory,
        threadId,
        resourceId,
        ...stopOptions,
        fixtures: llm => {
          llm.on({ endpoint: 'chat', userMessage: FOLLOW_UP }, { content: 'answered the follow-up' });
          llm.on(
            { endpoint: 'chat', userMessage: 'Please do the work.' },
            { toolCalls: [{ id: 'call_work', name: 'do_work', arguments: {} }] },
          );
        },
      });

      expect(accepted).toHaveLength(1);
      expect(accepted[0]).toMatchObject({ action: 'deliver' });

      // The stopped run made one request; the follow-up turn makes the second.
      await vi.waitFor(() => expect(getMock().getRequests()).toHaveLength(2), { timeout: 10_000 });
      const requests = getMock().getRequests();
      expect(requestText(requests[0])).not.toContain(FOLLOW_UP);
      expect(requestText(requests[1]).split(FOLLOW_UP)).toHaveLength(2);

      await vi.waitFor(async () => {
        const { messages } = await memory.recall({ threadId, resourceId });
        expect(messages.filter(message => JSON.stringify(message.content).includes(FOLLOW_UP))).toHaveLength(1);
        expect(JSON.stringify(messages.at(-1)?.content)).toContain('answered the follow-up');
      });
    },
  );
});
