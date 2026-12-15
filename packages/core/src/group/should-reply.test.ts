import type { DecisionModelV4 } from '@ai-sdk/provider-v7';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { expect, it, vi } from 'vitest';
import { Agent } from '../agent';
import { Classifier } from '../classifier';
import { Mastra } from '../mastra';
import { InMemoryStore } from '../storage/mock';
import { Conversation, replyWhen } from './index';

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

it('does not run an observer when the classifier says no', async () => {
  const writer = agent('writer', 'Works offline.');
  const reviewer = agent('reviewer', 'Looks good to me!');
  const { model, doDecide } = decisions(() => ({ reply: { type: 'boolean', probability: 0.1 } }));
  const room = await Conversation.create({
    storage: new InMemoryStore(),
    resourceId: 'team',
    participants: {
      writer: writer.agent,
      reviewer: {
        agent: reviewer.agent,
        shouldReply: { classifier: new Classifier({ id: 'reply-check', model }) },
      },
    },
  });

  await room.post({ sender: 'abhi', content: '@writer headline', wait: true });

  expect(room.messages.map(m => m.sender)).toEqual(['abhi', 'writer']);
  expect(reviewer.doStream).not.toHaveBeenCalled();
  const state = (doDecide.mock.calls.at(-1)![0].state[0] as { value: any }).value;
  expect(state.participant).toBe('reviewer');
  expect(state.message).toEqual({ sender: 'writer', content: 'Works offline.' });
});

it('runs an observer when the classifier flags a problem', async () => {
  const writer = agent('writer', 'Syncs to the cloud.');
  const reviewer = agent('reviewer', 'v1 is offline-only.');
  const { model } = decisions(state =>
    state.message.content.includes('cloud')
      ? { reply: { type: 'boolean', probability: 0.9 } }
      : { reply: { type: 'boolean', probability: 0.1 } },
  );
  const room = await Conversation.create({
    storage: new InMemoryStore(),
    resourceId: 'team',
    participants: {
      writer: writer.agent,
      reviewer: {
        agent: reviewer.agent,
        shouldReply: { classifier: new Classifier({ id: 'reply-check', model }) },
      },
    },
  });

  await room.post({ sender: 'abhi', content: 'Offline-only. @writer headline', wait: true });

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
        shouldReply: replyWhen(classifier, answers => answers.topic.choice === 'pricing'),
      },
    },
  });

  await room.post({ sender: 'abhi', content: '@writer draft the pricing page', wait: true });

  expect(room.messages.map(m => m.sender)).toEqual(['abhi', 'writer', 'pricing']);
});

it('emits the reply check result and keeps the run going when a check fails', async () => {
  const writer = agent('writer', 'Done.');
  const reviewer = agent('reviewer', 'Never runs.');
  const room = await Conversation.create({
    storage: new InMemoryStore(),
    resourceId: 'team',
    participants: {
      writer: writer.agent,
      reviewer: {
        agent: reviewer.agent,
        shouldReply: () => {
          throw new Error('boom');
        },
      },
    },
  });
  const events: any[] = [];
  room.subscribe(e => void (e.type === 'participant.checked' && events.push(e)));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});

  await room.post({ sender: 'abhi', content: '@writer go', wait: true });

  expect(room.messages.map(m => m.sender)).toEqual(['abhi', 'writer']);
  expect(events.map(e => [e.handle, e.reply, e.error?.message])).toEqual([['reviewer', false, 'boom']]);
  error.mockRestore();
});

it('lets an addressed observer reply without running its reply check', async () => {
  const reviewer = agent('reviewer', 'Here.');
  const check = vi.fn(() => false);
  const room = new Conversation({ participants: { reviewer: { agent: reviewer.agent, shouldReply: check } } });

  await room.post({ sender: 'abhi', content: '@reviewer you there?', wait: true });

  expect(room.messages.map(m => m.sender)).toEqual(['abhi', 'reviewer']);
  expect(check).not.toHaveBeenCalled();
});

it('rejects shouldReply on a participant that is not an observer', () => {
  expect(
    () =>
      new Conversation({
        participants: { r: { agent: agent('r', '').agent, participation: 'always', shouldReply: () => true } },
      }),
  ).toThrow(/shouldReply only applies to observers/);
});

it('stores a reply check that references a registered classifier', async () => {
  const writer = agent('writer', 'Syncs to the cloud.');
  const reviewer = agent('reviewer', 'v1 is offline-only.');
  const { model } = decisions(state => ({
    reply: { type: 'boolean', probability: state.message.content.includes('cloud') ? 0.9 : 0.1 },
  }));
  const mastra = new Mastra({
    storage: new InMemoryStore(),
    agents: { writer: writer.agent, reviewer: reviewer.agent },
    classifiers: { reviewGate: new Classifier({ id: 'review-gate', model }) },
    logger: false,
  });

  await expect(
    mastra.groups.create({
      resourceId: 'team',
      name: 'Bad',
      participants: { writer: { id: 'writer' }, reviewer: { id: 'reviewer', shouldReply: { classifier: 'missing' } } },
    }),
  ).rejects.toThrow();
  const created = await mastra.groups.create({
    resourceId: 'team',
    name: 'Launch',
    participants: {
      writer: { id: 'writer' },
      reviewer: { id: 'reviewer', shouldReply: { classifier: 'review-gate' } },
    },
  });
  const group = await mastra.groups.get(created.id, { resourceId: 'team' });
  expect(group.participants.reviewer).toEqual({
    id: 'reviewer',
    shouldReply: { classifier: 'review-gate' },
  });

  const room = await group.createConversation();
  await room.post({ sender: 'abhi', content: '@writer headline', wait: true });

  expect(room.messages.map(m => m.sender)).toEqual(['abhi', 'writer', 'reviewer']);
});
