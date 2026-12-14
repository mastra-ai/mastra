import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { expect, it } from 'vitest';
import { Agent } from '../agent';
import { defaultRouter, Group } from '../group';
import type { Router } from '../group';
import { InMemoryStore } from '../storage/mock';

const finish = { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
const agent = (id: string, reply: string) =>
  new Agent({
    id,
    name: id,
    instructions: id,
    model: new MockLanguageModelV2({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'x' },
          { type: 'text-delta', id: 'x', delta: reply },
          { type: 'text-end', id: 'x' },
          finish,
        ]),
      }),
    }),
  });

it('lets a group router decide who answers, in branches and after reload', async () => {
  const seen: string[] = [];
  // Every human post goes to the lead; the lead hands off by mention as usual.
  const router: Router = input => {
    seen.push(`${input.message.sender}:${[...input.spoke].join(',')}`);
    return input.message.role === 'human' ? ['lead'] : defaultRouter(input);
  };
  const location = { storage: new InMemoryStore(), resourceId: 'team' };
  const group = new Group(
    {
      id: 'launch',
      participants: { lead: agent('lead', 'On it, @scout check competitors.'), scout: agent('scout', 'Done.') },
      router,
    },
    location,
  );

  const room = await group.createConversation();
  const first = await room.send({ sender: 'abhi', content: '@scout what do competitors do?' });
  expect(first.map(m => m.sender)).toEqual(['abhi', 'lead', 'scout']);
  expect(seen).toEqual(['abhi:', 'lead:lead', 'scout:lead,scout']);

  const restored = await group.getConversation(room.id);
  const thread = await restored.branch({ messageId: first[0]!.id });
  const reply = await thread.send({ sender: 'abhi', content: 'scout, anything else?' });
  expect(reply.map(m => m.sender)).toEqual(['abhi', 'lead', 'scout']);
});

it('drops unknown handles and the sender from routes', async () => {
  const group = new Group({
    participants: { solo: agent('solo', '@solo @ghost thanks') },
    router: () => ['solo', 'ghost', 'solo'],
  });
  const room = await group.createConversation();
  const messages = await room.send({ sender: 'abhi', content: 'hi' });
  expect(messages.map(m => m.sender)).toEqual(['abhi', 'solo']);
});
