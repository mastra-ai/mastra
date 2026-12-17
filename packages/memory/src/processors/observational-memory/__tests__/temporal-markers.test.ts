import { readFileSync } from 'node:fs';

import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import type { AgentSignalInput, MastraDBMessage, MastraMessageContentV2 } from '@mastra/core/agent';
import { createSignal, MessageList } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/di';
import { InMemoryDB, InMemoryMemory } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';

import { formatTemporalGap, formatTemporalTimestamp } from '../date-utils';
import { ObservationalMemory } from '../observational-memory';
import type { MemoryContextProvider } from '../processor';
import { ObservationalMemoryProcessor } from '../processor';
import { getTemporalGapReminder } from '../temporal-markers';

function createMessage(params: {
  id: string;
  text: string;
  role?: 'user' | 'assistant';
  timestamp: string | number;
  partTimestamps?: number[];
  threadId: string;
  resourceId: string;
}): MastraDBMessage {
  const createdAt = new Date(params.timestamp);
  const partTimestamps = params.partTimestamps ?? [createdAt.getTime()];
  const content: MastraMessageContentV2 = {
    format: 2,
    parts: partTimestamps.map(createdAt => ({ type: 'text' as const, text: params.text, createdAt })),
  };

  return {
    id: params.id,
    role: params.role ?? 'user',
    content,
    type: 'text',
    createdAt,
    threadId: params.threadId,
    resourceId: params.resourceId,
  };
}

type FixtureRow = {
  id: string;
  role: 'user' | 'assistant';
  createdAt: string;
  content: string;
  resourceId: string;
  thread_id?: string;
};

function loadTemporalGapDbFixture(): FixtureRow[] {
  return JSON.parse(
    readFileSync(new URL('./fixtures/temporal-gap-db-fixture.json', import.meta.url), 'utf8'),
  ) as FixtureRow[];
}

function parseRowContent(row: FixtureRow): MastraMessageContentV2 {
  return JSON.parse(row.content) as MastraMessageContentV2;
}

function getTopLevelGapMs(previousRow: FixtureRow, nextRow: FixtureRow) {
  return new Date(nextRow.createdAt).getTime() - new Date(previousRow.createdAt).getTime();
}

function getPartGapMs(previousRow: FixtureRow, nextRow: FixtureRow) {
  const previousContent = parseRowContent(previousRow);
  const nextContent = parseRowContent(nextRow);
  const previousPartTimestamps = previousContent.parts
    .map(part => ('createdAt' in part ? part.createdAt : undefined))
    .filter((timestamp): timestamp is number => typeof timestamp === 'number');
  const nextPartTimestamps = nextContent.parts
    .map(part => ('createdAt' in part ? part.createdAt : undefined))
    .filter((timestamp): timestamp is number => typeof timestamp === 'number');

  return nextPartTimestamps[0]! - previousPartTimestamps[previousPartTimestamps.length - 1]!;
}

function createMemoryProvider(messages: MastraDBMessage[]): MemoryContextProvider {
  return {
    getContext: async () => ({
      systemMessage: undefined,
      messages,
      hasObservations: false,
      omRecord: null,
      continuationMessage: undefined,
      otherThreadsContext: undefined,
    }),
    persistMessages: async () => {},
  };
}

function createTestSendSignal(messageList: MessageList, capturedParts: unknown[] = []) {
  return async (signalInput: AgentSignalInput) => {
    const signal = messageList.addSignal(createSignal(signalInput));
    capturedParts.push(signal.toDataPart());
    return signal;
  };
}

describe('ObservationalMemoryProcessor temporal markers', () => {
  it('formats temporal gaps using two-unit durations', () => {
    expect(formatTemporalGap(10 * 60 * 1000 - 1)).toBeNull();

    const cases = [
      { diffMs: 10 * 60 * 1000, expected: '10 minutes later' },
      { diffMs: 15 * 60 * 1000, expected: '15 minutes later' },
      { diffMs: 30 * 60 * 1000, expected: '30 minutes later' },
      { diffMs: 45 * 60 * 1000, expected: '45 minutes later' },
      { diffMs: 60 * 60 * 1000, expected: '1 hour later' },
      { diffMs: 60 * 60 * 1000 + 26 * 60 * 1000, expected: '1 hour 26 minutes later' },
      { diffMs: 6 * 60 * 60 * 1000 + 44 * 60 * 1000, expected: '6 hours 44 minutes later' },
      { diffMs: 24 * 60 * 60 * 1000, expected: '1 day later' },
      { diffMs: 24 * 60 * 60 * 1000 + 13 * 60 * 60 * 1000, expected: '1 day 13 hours later' },
      { diffMs: 7 * 24 * 60 * 60 * 1000, expected: '1 week later' },
      { diffMs: 7 * 24 * 60 * 60 * 1000 + 3 * 24 * 60 * 60 * 1000, expected: '1 week 3 days later' },
      { diffMs: 30 * 24 * 60 * 60 * 1000, expected: '1 month later' },
      { diffMs: 30 * 24 * 60 * 60 * 1000 + 14 * 24 * 60 * 60 * 1000, expected: '1 month 2 weeks later' },
      { diffMs: 365 * 24 * 60 * 60 * 1000, expected: '1 year later' },
      { diffMs: 365 * 24 * 60 * 60 * 1000 + 60 * 24 * 60 * 60 * 1000, expected: '1 year 2 months later' },
    ];

    for (const { diffMs, expected } of cases) {
      expect(formatTemporalGap(diffMs)).toBe(expected);
    }
  });

  it('labels the reported db fixture gap honestly', () => {
    const rows = loadTemporalGapDbFixture();
    const newerMessage = rows[0]!;
    const markerRow = rows[1]!;
    const previousVisibleMessage = rows[2]!;
    const markerContent = parseRowContent(markerRow);
    const { gapMs } = markerContent.metadata as { gapMs: number };

    expect(markerRow.id.startsWith('__temporal_gap_')).toBe(true);
    expect(markerContent.metadata).toMatchObject({
      reminderType: 'temporal-gap',
      gapText: '11 hours 13 minutes later',
      gapMs: 40433500,
      timestampMs: 1745333315959,
      precedesMessageId: newerMessage.id,
      systemReminder: {
        type: 'temporal-gap',
        gapText: '11 hours 13 minutes later',
        gapMs: 40433500,
        timestampMs: 1745333315959,
        precedesMessageId: newerMessage.id,
      },
    });
    expect(getTopLevelGapMs(previousVisibleMessage, newerMessage)).toBe(39911979);
    expect(getPartGapMs(previousVisibleMessage, newerMessage)).toBe(39884770);
    expect(gapMs).toBeGreaterThan(getTopLevelGapMs(previousVisibleMessage, newerMessage));
    expect(gapMs).toBeGreaterThan(getPartGapMs(previousVisibleMessage, newerMessage));
    expect(formatTemporalGap(gapMs)).toBe('11 hours 13 minutes later');
  });

  it('inserts temporal gap markers after history loads on step 0', async () => {
    const threadId = 'temporal-markers-thread';
    const resourceId = 'temporal-markers-resource';
    const history = [
      createMessage({
        id: 'history-1',
        text: 'First history message',
        role: 'user',
        timestamp: '2025-01-01T08:00:00.000Z',
        threadId,
        resourceId,
      }),
      createMessage({
        id: 'history-2',
        text: 'Second history message',
        role: 'assistant',
        timestamp: '2025-01-01T08:20:00.000Z',
        threadId,
        resourceId,
      }),
    ];

    const inputMessage = createMessage({
      id: 'input-1',
      text: 'Current user message',
      role: 'user',
      timestamp: '2025-01-01T08:50:00.000Z',
      threadId,
      resourceId,
    });

    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: 'Temporal markers',
        createdAt: new Date('2025-01-01T08:00:00.000Z'),
        updatedAt: new Date('2025-01-01T08:00:00.000Z'),
        metadata: {},
      },
    });

    const model = new MockLanguageModelV2({
      doGenerate: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop' as const,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        content: [{ type: 'text' as const, text: 'ok' }],
        warnings: [],
      }),
    });

    const om = new ObservationalMemory({
      storage,
      scope: 'thread',
      model: model as any,
      observation: { messageTokens: 500_000 },
      reflection: { observationTokens: 500_000 },
    });

    const processor = new ObservationalMemoryProcessor(om, createMemoryProvider(history), {
      temporalMarkers: true,
    });
    const messageList = new MessageList({ threadId, resourceId });
    messageList.add(inputMessage, 'input');

    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread: { id: threadId }, resourceId });

    const capturedParts: unknown[] = [];
    const sendSignal = createTestSendSignal(messageList, capturedParts);

    await processor.processInputStep({
      messageList,
      messages: [inputMessage],
      requestContext,
      stepNumber: 0,
      state: {},
      steps: [],
      systemMessages: [],
      model: model as any,
      retryCount: 0,
      sendSignal,
      abort: (() => {
        throw new Error('aborted');
      }) as any,
    });

    const allMessages = messageList.get.all.db();
    const markers = allMessages.filter(message => message.id.startsWith('__temporal_gap_'));
    const check = messageList.makeMessageSourceChecker();
    const expectedTimestamp = formatTemporalTimestamp(new Date('2025-01-01T08:50:00Z'));
    const expectedTimestampMs = new Date('2025-01-01T08:50:00Z').getTime();

    expect(markers).toHaveLength(1);
    expect(markers[0]!.role).toBe('signal');
    expect(markers.map(marker => check.getSource(marker))).toEqual(['input']);
    expect(allMessages.map(message => message.id)).toEqual(['history-1', 'history-2', markers[0]!.id, 'input-1']);
    expect(markers[0]!.content.parts[0]).toMatchObject({
      type: 'text',
      text: `30 minutes later — ${expectedTimestamp}`,
    });
    expect(markers[0]!.content.metadata?.signal).toMatchObject({
      id: markers[0]!.id,
      type: 'reactive',
      tagName: 'system-reminder',
      attributes: {
        type: 'temporal-gap',
        gapText: '30 minutes later',
        gapMs: 30 * 60 * 1000,
        timestamp: expectedTimestamp,
        timestampMs: expectedTimestampMs,
        precedesMessageId: 'input-1',
      },
      metadata: {
        reminderType: 'temporal-gap',
        gapText: '30 minutes later',
        gapMs: 30 * 60 * 1000,
        timestamp: expectedTimestamp,
        timestampMs: expectedTimestampMs,
        precedesMessageId: 'input-1',
        systemReminder: {
          type: 'temporal-gap',
          message: `30 minutes later — ${expectedTimestamp}`,
          gapText: '30 minutes later',
          gapMs: 30 * 60 * 1000,
          timestamp: expectedTimestamp,
          timestampMs: expectedTimestampMs,
          precedesMessageId: 'input-1',
        },
      },
    });
    expect(capturedParts.filter((part: any) => part.type === 'data-signal')).toEqual([
      expect.objectContaining({
        type: 'data-signal',
        data: expect.objectContaining({
          type: 'reactive',
          tagName: 'system-reminder',
          contents: `30 minutes later — ${expectedTimestamp}`,
          attributes: expect.objectContaining({
            type: 'temporal-gap',
            gapText: '30 minutes later',
            precedesMessageId: 'input-1',
            gapMs: 30 * 60 * 1000,
            timestamp: expectedTimestamp,
            timestampMs: expectedTimestampMs,
          }),
        }),
      }),
    ]);
  });

  it("shows the reminder's time in the user's time zone when a host passes one", () => {
    const threadId = 'temporal-gap-time-zone-thread';
    const resourceId = 'temporal-gap-time-zone-resource';
    const previous = createMessage({
      id: 'previous',
      text: 'Earlier answer',
      role: 'assistant',
      timestamp: '2025-01-15T08:00:00.000Z',
      threadId,
      resourceId,
    });
    const message = createMessage({
      id: 'next',
      text: 'Back again',
      timestamp: '2025-01-15T10:00:00.000Z',
      threadId,
      resourceId,
    });

    const saoPaulo = getTemporalGapReminder(previous, message, 'America/Sao_Paulo');
    const tokyo = getTemporalGapReminder(previous, message, 'Asia/Tokyo');

    expect(saoPaulo?.contents).toMatch(/^2 hours later — 01\/15\/2025, 7:00\sAM GMT-3$/);
    expect(saoPaulo?.attributes).toMatchObject({ gapText: '2 hours later', precedesMessageId: 'next' });
    expect(saoPaulo?.attributes.timestamp).toMatch(/^01\/15\/2025, 7:00\sAM GMT-3$/);
    expect(saoPaulo?.metadata.systemReminder.message).toBe(saoPaulo?.contents);
    expect(tokyo?.contents).toMatch(/^2 hours later — 01\/15\/2025, 7:00\sPM GMT\+9$/);
    expect(tokyo?.metadata.timestamp).toMatch(/^01\/15\/2025, 7:00\sPM GMT\+9$/);
    expect(getTemporalGapReminder(previous, { ...message, content: previous.content }, 'Asia/Tokyo')).toBeUndefined();

    // A zone the runtime does not know falls back to the process zone instead of throwing.
    const unknownZone = getTemporalGapReminder(previous, message, 'Mars/Olympus_Mons');
    expect(unknownZone?.contents).toBe(getTemporalGapReminder(previous, message)?.contents);
    expect(unknownZone?.attributes.timestamp).toBe(formatTemporalTimestamp(new Date('2025-01-15T10:00:00.000Z')));
  });

  it('gives no reminder when either message has an invalid time', () => {
    const threadId = 'temporal-gap-invalid-thread';
    const resourceId = 'temporal-gap-invalid-resource';
    const valid = (id: string, timestamp: string) =>
      createMessage({ id, text: 'Hello', timestamp, threadId, resourceId });
    const invalid = (id: string, partTimestamp: number) =>
      createMessage({
        id,
        text: 'Hello',
        timestamp: '2025-01-15T08:00:00.000Z',
        partTimestamps: [partTimestamp],
        threadId,
        resourceId,
      });

    expect(
      getTemporalGapReminder(invalid('previous', Number.NaN), valid('next', '2025-01-15T10:00:00.000Z')),
    ).toBeUndefined();
    // Finite but past the Date range: formatting it would print "Invalid Date".
    expect(
      getTemporalGapReminder(valid('previous', '2025-01-15T08:00:00.000Z'), invalid('next', 1e17)),
    ).toBeUndefined();
  });

  it('inserts no marker when the previous message has an invalid time', async () => {
    const threadId = 'temporal-markers-invalid-thread';
    const resourceId = 'temporal-markers-invalid-resource';
    const history = [
      createMessage({
        id: 'history-1',
        text: 'Earlier answer',
        role: 'assistant',
        timestamp: '2025-01-01T08:00:00.000Z',
        partTimestamps: [Number.NaN],
        threadId,
        resourceId,
      }),
    ];
    const inputMessage = createMessage({
      id: 'input-1',
      text: 'Current user message',
      timestamp: '2025-01-01T10:00:00.000Z',
      threadId,
      resourceId,
    });

    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: 'Temporal markers invalid time',
        createdAt: new Date('2025-01-01T08:00:00.000Z'),
        updatedAt: new Date('2025-01-01T08:00:00.000Z'),
        metadata: {},
      },
    });
    const model = new MockLanguageModelV2({
      doGenerate: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop' as const,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        content: [{ type: 'text' as const, text: 'ok' }],
        warnings: [],
      }),
    });
    const om = new ObservationalMemory({
      storage,
      scope: 'thread',
      model: model as any,
      observation: { messageTokens: 500_000 },
      reflection: { observationTokens: 500_000 },
    });
    const processor = new ObservationalMemoryProcessor(om, createMemoryProvider(history), { temporalMarkers: true });
    const messageList = new MessageList({ threadId, resourceId });
    messageList.add(inputMessage, 'input');
    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread: { id: threadId }, resourceId });
    const capturedParts: unknown[] = [];

    await processor.processInputStep({
      messageList,
      messages: [inputMessage],
      requestContext,
      stepNumber: 0,
      state: {},
      steps: [],
      systemMessages: [],
      model: model as any,
      retryCount: 0,
      sendSignal: createTestSendSignal(messageList, capturedParts),
      abort: (() => {
        throw new Error('aborted');
      }) as any,
    });

    expect(messageList.get.all.db().map(message => message.id)).toEqual(['history-1', 'input-1']);
    expect(capturedParts.filter((part: any) => part.type === 'data-signal')).toEqual([]);
  });

  it('does not insert duplicate markers when step 0 is rerun for the same input', async () => {
    const threadId = 'temporal-markers-rerun-thread';
    const resourceId = 'temporal-markers-rerun-resource';
    const history = [
      createMessage({
        id: 'history-1',
        text: 'First history message',
        role: 'assistant',
        timestamp: '2025-01-01T08:00:00.000Z',
        threadId,
        resourceId,
      }),
    ];
    const inputMessage = createMessage({
      id: 'input-1',
      text: 'Current user message',
      role: 'user',
      timestamp: '2025-01-01T08:30:00.000Z',
      threadId,
      resourceId,
    });

    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: 'Temporal markers rerun',
        createdAt: new Date('2025-01-01T08:00:00.000Z'),
        updatedAt: new Date('2025-01-01T08:00:00.000Z'),
        metadata: {},
      },
    });

    const model = new MockLanguageModelV2({
      doGenerate: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop' as const,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        content: [{ type: 'text' as const, text: 'ok' }],
        warnings: [],
      }),
    });

    const om = new ObservationalMemory({
      storage,
      scope: 'thread',
      model: model as any,
      observation: { messageTokens: 500_000 },
      reflection: { observationTokens: 500_000 },
    });

    const processor = new ObservationalMemoryProcessor(om, createMemoryProvider(history), {
      temporalMarkers: true,
    });
    const messageList = new MessageList({ threadId, resourceId });
    messageList.add(inputMessage, 'input');

    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread: { id: threadId }, resourceId });

    const capturedParts: unknown[] = [];
    const sendSignal = createTestSendSignal(messageList, capturedParts);

    const args = {
      messageList,
      messages: [inputMessage],
      requestContext,
      stepNumber: 0,
      state: {},
      steps: [],
      systemMessages: [],
      model: model as any,
      retryCount: 0,
      sendSignal,
      abort: (() => {
        throw new Error('aborted');
      }) as any,
    };

    await processor.processInputStep(args);
    await processor.processInputStep(args);

    expect(messageList.get.all.db().filter(message => message.id.startsWith('__temporal_gap_'))).toHaveLength(1);
    expect(capturedParts.filter((part: any) => part.type === 'data-signal')).toHaveLength(1);
  });

  it('does not reinsert temporal markers on later steps', async () => {
    const threadId = 'temporal-markers-step-thread';
    const resourceId = 'temporal-markers-step-resource';
    const history = [
      createMessage({
        id: 'history-1',
        text: 'First history message',
        role: 'user',
        timestamp: '2025-01-01T08:00:00.000Z',
        threadId,
        resourceId,
      }),
    ];
    const inputMessage = createMessage({
      id: 'input-1',
      text: 'Current user message',
      role: 'user',
      timestamp: '2025-01-01T08:20:00.000Z',
      threadId,
      resourceId,
    });

    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    await storage.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: 'Temporal markers later step',
        createdAt: new Date('2025-01-01T08:00:00.000Z'),
        updatedAt: new Date('2025-01-01T08:00:00.000Z'),
        metadata: {},
      },
    });

    const model = new MockLanguageModelV2({
      doGenerate: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop' as const,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        content: [{ type: 'text' as const, text: 'ok' }],
        warnings: [],
      }),
    });

    const om = new ObservationalMemory({
      storage,
      scope: 'thread',
      model: model as any,
      observation: { messageTokens: 500_000 },
      reflection: { observationTokens: 500_000 },
    });

    const processor = new ObservationalMemoryProcessor(om, createMemoryProvider(history), {
      temporalMarkers: true,
    });
    const messageList = new MessageList({ threadId, resourceId });
    messageList.add(inputMessage, 'input');

    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread: { id: threadId }, resourceId });

    const sharedState: Record<string, unknown> = {};
    const capturedParts: unknown[] = [];
    const sendSignal = createTestSendSignal(messageList, capturedParts);

    const abort = (() => {
      throw new Error('aborted');
    }) as any;

    await processor.processInputStep({
      messageList,
      messages: [inputMessage],
      requestContext,
      stepNumber: 0,
      state: sharedState,
      steps: [],
      systemMessages: [],
      model: model as any,
      retryCount: 0,
      sendSignal,
      abort,
    });

    const markerCountAfterStep0 = messageList.get.all
      .db()
      .filter(message => message.id.startsWith('__temporal_gap_')).length;
    const reminderCountAfterStep0 = capturedParts.filter((part: any) => part.type === 'data-signal').length;

    messageList.add(
      createMessage({
        id: 'tool-1',
        text: 'Tool result',
        role: 'assistant',
        timestamp: '2025-01-01T08:21:00.000Z',
        threadId,
        resourceId,
      }),
      'response',
    );

    await processor.processInputStep({
      messageList,
      messages: messageList.get.all.db(),
      requestContext,
      stepNumber: 1,
      state: sharedState,
      steps: [],
      systemMessages: [],
      model: model as any,
      retryCount: 0,
      sendSignal,
      abort,
    });

    expect(messageList.get.all.db().filter(message => message.id.startsWith('__temporal_gap_'))).toHaveLength(
      markerCountAfterStep0,
    );
    expect(capturedParts.filter((part: any) => part.type === 'data-signal')).toHaveLength(reminderCountAfterStep0);
  });
});
