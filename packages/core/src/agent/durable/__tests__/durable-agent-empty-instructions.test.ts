import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';
import { globalRunRegistry } from '../run-registry';

describe('DurableAgent per-call instructions (#33681)', () => {
  const pubsub = new EventEmitterPubSub();

  afterEach(async () => {
    await pubsub.close();
  });

  it.each([
    ['omitted', undefined, 'DEFAULT INSTRUCTIONS'],
    ['an explicit string', 'CALL INSTRUCTIONS', 'CALL INSTRUCTIONS'],
    ['empty', '', undefined],
  ])('uses the right system instructions when the override is %s', async (_label, instructions, expected) => {
    const agent = new Agent({
      id: 'durable-empty-override',
      name: 'Durable Empty Override',
      instructions: 'DEFAULT INSTRUCTIONS',
      model: new MockLanguageModelV2() as LanguageModelV2,
    });
    const durableAgent = createDurableAgent({ agent, pubsub });

    const prep = await durableAgent.prepare('Hello', instructions === undefined ? {} : { instructions });
    globalRunRegistry.delete(prep.runId);

    const handedToRun = JSON.stringify(prep.workflowInput.messageListState);
    expect(handedToRun.includes('DEFAULT INSTRUCTIONS')).toBe(expected === 'DEFAULT INSTRUCTIONS');
    expect(handedToRun.includes('CALL INSTRUCTIONS')).toBe(expected === 'CALL INSTRUCTIONS');
  });
});
