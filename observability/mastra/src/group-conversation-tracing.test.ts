import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Conversation } from '@mastra/core/conversation';
import { Mastra } from '@mastra/core/mastra';
import { SpanType, TracingEventType } from '@mastra/core/observability';
import { InMemoryStore } from '@mastra/core/storage';
import { afterEach, expect, it } from 'vitest';

import { Observability } from './default';
import { TestExporter } from './exporters';

function textModel(text: string) {
  return new MockLanguageModelV2({
    doStream: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream([
        { type: 'text-start', id: 'x' },
        { type: 'text-delta', id: 'x', delta: text },
        { type: 'text-end', id: 'x' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ]),
    }),
  });
}

let observability: Observability | undefined;
afterEach(async () => {
  await observability?.shutdown();
});

it('traces a group post as one trace with each agent turn nested under it', async () => {
  const exporter = new TestExporter();
  observability = new Observability({ configs: { default: { serviceName: 'groups', exporters: [exporter] } } });
  const mastra = new Mastra({
    logger: false,
    observability,
    agents: {
      writer: new Agent({ id: 'writer', name: 'Writer', instructions: 'Write', model: textModel('@scout check it') }),
      scout: new Agent({ id: 'scout', name: 'Scout', instructions: 'Research', model: textModel('Checked.') }),
    },
  });
  const room = await Conversation.create({
    storage: new InMemoryStore(),
    resourceId: 'team',
    agents: { writer: mastra.getAgent('writer'), scout: mastra.getAgent('scout') },
  });

  const [posted] = await room.send({ sender: 'abhi', content: '@writer draft it' });

  const ended = exporter.getByEventType(TracingEventType.SPAN_ENDED).map(event => event.exportedSpan);
  const exchange = ended.find(span => span.type === SpanType.GENERIC && span.name === `conversation '${room.id}'`);
  expect(exchange).toMatchObject({
    isRootSpan: true,
    input: { sender: 'abhi', content: '@writer draft it' },
    metadata: { conversationId: room.id, messageId: posted!.id, recipients: ['writer'] },
    output: [
      { sender: 'writer', content: '@scout check it' },
      { sender: 'scout', content: 'Checked.' },
    ],
  });
  const runs = ended.filter(span => span.type === SpanType.AGENT_RUN);
  expect(runs.map(span => span.entityId)).toEqual(['writer', 'scout']);
  for (const run of runs) expect(run).toMatchObject({ traceId: exchange!.traceId, parentSpanId: exchange!.id });
  expect(exporter.getIncompleteSpans()).toEqual([]);
});
