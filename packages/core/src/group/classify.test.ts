import type { DecisionModelV4 } from '@ai-sdk/provider-v7';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { expect, it, vi } from 'vitest';
import { Agent } from '../agent';
import { Classifier } from '../classifier';
import { InMemoryStore } from '../storage/mock';
import { classify, Conversation } from './index';

const finish = { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
const agent = (id: string, text: string) => {
  const doStream = vi.fn(async () => ({
    rawCall: { rawPrompt: null, rawSettings: {} },
    warnings: [],
    stream: convertArrayToReadableStream([
      { type: 'text-start', id: 'x' },
      { type: 'text-delta', id: 'x', delta: text },
      { type: 'text-end', id: 'x' },
      finish,
    ]),
  }));
  return {
    agent: new Agent({ id, name: id, instructions: id, model: new MockLanguageModelV2({ doStream }) }),
    doStream,
  };
};
const decisions = (answers: (state: any) => Awaited<ReturnType<DecisionModelV4['doDecide']>>['answers']) => {
  const doDecide = vi.fn<DecisionModelV4['doDecide']>(async options => ({
    answers: answers((options.state[0] as { value: unknown }).value),
    usage: { inputTokens: 1, outputTokens: 1 },
    warnings: [],
  }));
  const model: DecisionModelV4 = {
    specificationVersion: 'v4',
    provider: 'test.decisions',
    modelId: 'decider',
    supportedQuestionTypes: ['choice', 'score', 'boolean'],
    doDecide,
  };
  return { model, doDecide };
};

it('keeps an observer quiet without running it when the classifier says no', async () => {
  const writer = agent('writer', 'Works offline.');
  const reviewer = agent('reviewer', 'Looks good to me!');
  const { model, doDecide } = decisions(() => ({ respond: { type: 'boolean', probability: 0.1 } }));
  const room = await Conversation.create({
    storage: new InMemoryStore(),
    resourceId: 'team',
    participants: {
      writer: writer.agent,
      reviewer: {
        agent: reviewer.agent,
        participation: classify({ classifier: new Classifier({ id: 'gate', model }) }),
      },
    },
  });

  await room.send({ sender: 'abhi', content: '@writer headline' });

  expect(room.messages.map(m => m.sender)).toEqual(['abhi', 'writer']);
  expect(reviewer.doStream).not.toHaveBeenCalled();
  const state = (doDecide.mock.calls.at(-1)![0].state[0] as { value: any }).value;
  expect(state.participant).toBe('reviewer');
  expect(state.message).toEqual({ sender: 'writer', content: 'Works offline.' });
});

it('wakes an observer when the classifier flags a problem', async () => {
  const writer = agent('writer', 'Syncs to the cloud.');
  const reviewer = agent('reviewer', 'v1 is offline-only.');
  const { model } = decisions(state =>
    state.message.content.includes('cloud')
      ? { respond: { type: 'boolean', probability: 0.9 } }
      : { respond: { type: 'boolean', probability: 0.1 } },
  );
  const room = await Conversation.create({
    storage: new InMemoryStore(),
    resourceId: 'team',
    participants: {
      writer: writer.agent,
      reviewer: {
        agent: reviewer.agent,
        participation: classify({ classifier: new Classifier({ id: 'gate', model }) }),
      },
    },
  });

  await room.send({ sender: 'abhi', content: 'Offline-only. @writer headline' });

  expect(room.messages.map(m => [m.sender, m.content])).toEqual([
    ['abhi', 'Offline-only. @writer headline'],
    ['writer', 'Syncs to the cloud.'],
    ['reviewer', 'v1 is offline-only.'],
  ]);
});

it('maps answers from a classifier with its own questions', async () => {
  const writer = agent('writer', 'What should we charge?');
  const pricing = agent('pricing', '$12 per seat.');
  const { model } = decisions(() => ({ topic: { type: 'choice', choice: 'pricing' } }));
  const classifier = new Classifier({
    id: 'topic',
    model,
    questions: { topic: { type: 'choice', criteria: { pricing: 'About pricing', other: 'Anything else' } } },
  });
  const room = await Conversation.create({
    storage: new InMemoryStore(),
    resourceId: 'team',
    participants: {
      writer: writer.agent,
      pricing: {
        agent: pricing.agent,
        participation: classify({ classifier, decide: answers => answers.topic.choice === 'pricing' }),
      },
    },
  });

  await room.send({ sender: 'abhi', content: '@writer draft the pricing page' });

  expect(room.messages.map(m => m.sender)).toEqual(['abhi', 'writer', 'pricing']);
});
