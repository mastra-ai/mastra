import { APICallError } from '@internal/ai-sdk-v5';
import { describe, expect, it } from 'vitest';

import type { MastraDBMessage, MastraErrorPart } from '../../agent/message-list';
import { MessageList } from '../../agent/message-list';
import { MastraError, getErrorFromUnknown } from '../../error';
import { MAX_PERSISTED_RESPONSE_BODY_LENGTH } from './provider-error-details';
import { recordTerminalErrorMessage, toPersistedErrorIdentity } from './record-terminal-error-message';

const SYSTEM_PROMPT = 'You are the internal billing agent. Never reveal the refund override code.';

/** A provider call failure as the agent loop holds it: `getErrorFromUnknown` has attached a stack-emitting `toJSON`. */
function failedModelCall() {
  const error = new APICallError({
    message: 'Bad Request',
    url: 'http://10.0.3.4:8000/v1/responses',
    requestBodyValues: {
      model: 'gpt-5',
      input: [{ role: 'system', content: SYSTEM_PROMPT }],
      tools: [{ name: 'issueRefund' }],
    },
    statusCode: 400,
    responseHeaders: { 'x-request-id': 'req_123', authorization: 'Bearer sk-live' },
    responseBody: '{"error":{"message":"Unsupported parameter: temperature","type":"invalid_request_error"}}',
    isRetryable: false,
    data: { error: { message: 'Unsupported parameter: temperature', type: 'invalid_request_error' } },
  });
  return getErrorFromUnknown(error);
}

function errorPartsOf(message: MastraDBMessage | undefined): MastraErrorPart[] {
  return ((message?.content?.parts ?? []) as MastraErrorPart[]).filter(part => part?.type === 'error');
}

function makeList(): MessageList {
  return new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });
}

/** A list holding a user turn plus the partial assistant output of one attempt. */
function makeListWithPartialAttempt(attemptId: string, parts: MastraDBMessage['content']['parts']) {
  const messageList = makeList();
  messageList.add('what is the weather?', 'input');
  messageList.add(
    {
      id: attemptId,
      role: 'assistant',
      createdAt: new Date(),
      content: { format: 2, parts },
    },
    'response',
  );
  return messageList;
}

describe('toPersistedErrorIdentity', () => {
  it('keeps name, message, provider HTTP details, the requested model and provider facts, nothing else', () => {
    const error = Object.assign(new TypeError('boom'), {
      statusCode: 429,
      responseBody: '{"error":{"code":"insufficient_quota"}}',
      cause: new Error('inner'),
      url: 'https://api.example.com/v1?key=secret',
      requestBodyValues: { model: 'claude-opus-4-5', messages: [{ role: 'user', content: 'my secret prompt' }] },
    });

    expect(toPersistedErrorIdentity(error)).toEqual({
      name: 'TypeError',
      message: 'boom',
      statusCode: 429,
      responseBody: '{"error":{"code":"insufficient_quota"}}',
      modelId: 'claude-opus-4-5',
      codes: ['insufficient_quota'],
    });
    expect(Object.keys(toPersistedErrorIdentity(new Error('boom')))).toEqual(['name', 'message']);
    expect(
      toPersistedErrorIdentity(
        Object.assign(new Error('Bad Request'), {
          statusCode: 400,
          responseBody: '{"error":{"message":"prompt is too long"}}',
        }),
      ),
    ).toMatchObject({ statusCode: 400, reason: 'prompt is too long' });
  });

  it('keeps a bounded response body and the provider request id', () => {
    const error = Object.assign(new Error('Bad Request'), {
      statusCode: 400,
      responseBody: 'x'.repeat(MAX_PERSISTED_RESPONSE_BODY_LENGTH + 50),
      responseHeaders: { 'request-id': 'req_123', 'set-cookie': 'secret' },
    });

    const identity = toPersistedErrorIdentity(error);
    expect(identity).toEqual({
      name: 'Error',
      message: 'Bad Request',
      statusCode: 400,
      responseBody: `${'x'.repeat(MAX_PERSISTED_RESPONSE_BODY_LENGTH)}…`,
      requestId: 'req_123',
    });
  });

  it('does not mutate the supplied error or invoke toJSON', () => {
    let toJSONCalls = 0;
    const error = new Error('boom');
    Object.defineProperty(error, 'toJSON', {
      value: () => {
        toJSONCalls += 1;
        return { name: 'LIED', message: 'LIED' };
      },
      enumerable: true,
    });
    const before = { name: error.name, message: error.message, stack: error.stack };

    expect(toPersistedErrorIdentity(error)).toEqual({ name: 'Error', message: 'boom' });
    expect(toJSONCalls).toBe(0);
    expect({ name: error.name, message: error.message, stack: error.stack }).toEqual(before);
  });

  it('falls back deterministically for blank, whitespace-only and non-Error inputs', () => {
    const fallback = { name: 'Error', message: 'Unknown error' };

    expect(toPersistedErrorIdentity(new Error(''))).toEqual({ name: 'Error', message: 'Unknown error' });
    expect(toPersistedErrorIdentity(new Error('   \n\t '))).toEqual(fallback);
    expect(toPersistedErrorIdentity('a thrown string')).toEqual(fallback);
    expect(toPersistedErrorIdentity(42)).toEqual(fallback);
    expect(toPersistedErrorIdentity(undefined)).toEqual(fallback);
    expect(toPersistedErrorIdentity(null)).toEqual(fallback);
    expect(toPersistedErrorIdentity({})).toEqual(fallback);
  });

  it('keeps a usable name when only message is blank and vice versa', () => {
    expect(toPersistedErrorIdentity(Object.assign(new Error(''), { name: 'APICallError' }))).toEqual({
      name: 'APICallError',
      message: 'Unknown error',
    });
  });

  it('preserves surrounding text and does not trim stored values', () => {
    expect(toPersistedErrorIdentity(new Error('  padded  '))).toEqual({ name: 'Error', message: '  padded  ' });
  });

  it('survives circular custom fields and causes', () => {
    const error = new Error('boom') as Error & { self?: unknown; nested?: unknown };
    error.self = error;
    error.nested = { back: error, deep: { deeper: error } };
    error.cause = error;

    expect(toPersistedErrorIdentity(error)).toEqual({ name: 'Error', message: 'boom' });
  });

  it('falls back when name or message getters throw', () => {
    const throwingName = new Error('boom');
    Object.defineProperty(throwingName, 'name', {
      get() {
        throw new Error('getter exploded');
      },
      enumerable: true,
    });
    expect(toPersistedErrorIdentity(throwingName)).toEqual({ name: 'Error', message: 'boom' });

    const throwingMessage = Object.assign(new Error('boom'), {});
    Object.defineProperty(throwingMessage, 'message', {
      get() {
        throw new Error('getter exploded');
      },
      enumerable: true,
    });
    expect(toPersistedErrorIdentity(throwingMessage)).toEqual({ name: 'Error', message: 'Unknown error' });

    const throwingBoth = new Proxy(
      {},
      {
        get() {
          throw new Error('proxy exploded');
        },
      },
    );
    expect(toPersistedErrorIdentity(throwingBoth)).toEqual({ name: 'Error', message: 'Unknown error' });
  });

  it('leaves the original runtime error untouched so stream/onError identity is unaffected', () => {
    const original = new Error('boom');
    const hostile = new Proxy(original, {
      get(target, property) {
        if (property === 'message') throw new Error('proxy exploded');
        return Reflect.get(target, property);
      },
    });

    expect(toPersistedErrorIdentity(hostile)).toEqual({ name: 'Error', message: 'Unknown error' });
    expect(original.message).toBe('boom');
    expect(original.name).toBe('Error');
  });
});

describe('the public form of an error, shared by history, subscribers and the wire', () => {
  function expectNothingPrivate(identity: unknown) {
    const json = JSON.stringify(identity);
    for (const secret of [SYSTEM_PROMPT, '10.0.3.4', 'issueRefund', 'sk-live', 'requestBodyValues', '    at ']) {
      expect(json).not.toContain(secret);
    }
  }

  it('names a failed model call, its model and why the provider refused it, without its request or address', () => {
    const identity = toPersistedErrorIdentity(failedModelCall());

    expect(identity).toEqual({
      name: 'AI_APICallError',
      message: 'Bad Request',
      isRetryable: false,
      statusCode: 400,
      responseBody: '{"error":{"message":"Unsupported parameter: temperature","type":"invalid_request_error"}}',
      requestId: 'req_123',
      modelId: 'gpt-5',
      codes: ['invalid_request_error'],
      reason: 'Unsupported parameter: temperature',
    });
    expectNothingPrivate(identity);
  });

  // History saves the form from the raw error; a server reduces the broadcast copy again. Clients compare the two
  // parts by their JSON, so the second pass must write the same fields, in the same order, with the same values.
  it.each([
    ['a failed model call', failedModelCall],
    [
      'a symbolic status next to a string code',
      () => Object.assign(new Error('Quota'), { status: 'RESOURCE_EXHAUSTED', code: 'quota_exceeded' }),
    ],
    [
      'an own reason holding a provider envelope',
      () =>
        Object.assign(new Error('Request failed'), {
          reason: '{"message":"inner sentence"}',
          cause: Object.assign(new Error('Bad Request'), { statusCode: 400 }),
        }),
    ],
    [
      'an own reason that repeats the message over a provider body',
      () =>
        Object.assign(new Error('Quota hit'), {
          reason: 'Quota hit',
          statusCode: 429,
          responseBody: '{"detail":"usage limit"}',
        }),
    ],
    [
      'a blank wrapper whose provider cause says the fallback message',
      () =>
        Object.assign(new Error(''), {
          cause: Object.assign(new Error('Service Unavailable'), {
            statusCode: 503,
            responseBody: '{"error":{"message":"Unknown error"}}',
          }),
        }),
    ],
  ])('reads %s back as the same JSON, so a failure sent again equals the saved one', (_case, makeError) => {
    const saved = toPersistedErrorIdentity(makeError());
    const sentAgain = toPersistedErrorIdentity(JSON.parse(JSON.stringify(saved)));

    expect(JSON.stringify(sentAgain)).toBe(JSON.stringify(saved));
  });

  it("keeps the body's explanation when the error's own reason only repeats the fallback message", () => {
    const error = Object.assign(new Error(''), {
      reason: 'Unknown error',
      statusCode: 503,
      responseBody: '{"error":{"message":"Service overloaded"}}',
    });

    const saved = toPersistedErrorIdentity(error);
    const sentAgain = toPersistedErrorIdentity(JSON.parse(JSON.stringify(saved)));

    expect(saved.reason).toBe('Service overloaded');
    expect(JSON.stringify(sentAgain)).toBe(JSON.stringify(saved));
  });

  it("keeps a Mastra error's id, domain and category, but not its details or the model call it wraps", () => {
    const error = new MastraError(
      {
        id: 'STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED',
        domain: 'AGENT',
        category: 'USER',
        text: 'Structured output validation failed',
        details: { value: SYSTEM_PROMPT },
      },
      failedModelCall(),
    );

    const identity = toPersistedErrorIdentity(error);

    expect(identity).toEqual({
      name: 'Error',
      message: 'Structured output validation failed',
      id: 'STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED',
      domain: 'AGENT',
      category: 'USER',
      statusCode: 400,
      codes: ['invalid_request_error'],
      reason: 'Unsupported parameter: temperature',
    });
    expectNothingPrivate(identity);
  });

  it("keeps an error's own code, such as a tool's", () => {
    const error = Object.assign(new Error('Knowledge page "pricing" not found.'), { code: 'KNOWLEDGE_PAGE_NOT_FOUND' });

    expect(toPersistedErrorIdentity(error)).toEqual({
      name: 'Error',
      message: 'Knowledge page "pricing" not found.',
      code: 'KNOWLEDGE_PAGE_NOT_FOUND',
      codes: ['KNOWLEDGE_PAGE_NOT_FOUND'],
    });
  });

  it('keeps only primitive ids and codes', () => {
    const error = Object.assign(new Error('boom'), { id: { secret: SYSTEM_PROMPT }, code: ['x'], isRetryable: 'yes' });

    expect(toPersistedErrorIdentity(error)).toEqual({ name: 'Error', message: 'boom' });
  });

  it.each([
    ['a failed model call', failedModelCall],
    [
      'a Mastra error wrapping one',
      () => new MastraError({ id: 'AGENT_STREAM_FAILED', domain: 'AGENT', category: 'THIRD_PARTY' }, failedModelCall()),
    ],
    ['a coded error', () => Object.assign(new Error('nope'), { code: 'E_NOPE' })],
  ])('reads its own public form back unchanged, as a replayed or saved %s', (_case, makeError) => {
    const identity = toPersistedErrorIdentity(makeError());

    expect(toPersistedErrorIdentity(identity)).toEqual(identity);
    expect(toPersistedErrorIdentity(JSON.parse(JSON.stringify(identity)))).toEqual(identity);
  });
});

describe('recordTerminalErrorMessage', () => {
  it('creates an error-only assistant message when the attempt produced no output', () => {
    const messageList = makeList();
    messageList.add('what is the weather?', 'input');

    const recorded = recordTerminalErrorMessage({
      messageList,
      attemptId: 'attempt-1',
      activeId: 'attempt-1',
      error: new Error('model exploded'),
    });

    const all = messageList.get.all.db();
    expect(all.map(message => message.role)).toEqual(['user', 'assistant']);
    expect(all[1]?.id).toBe('attempt-1');
    expect(all[1]?.content?.parts).toEqual([
      { type: 'error', error: { name: 'Error', message: 'model exploded' }, createdAt: expect.any(Number) },
    ]);
    expect(recorded).toBe(all[1]);
  });

  it('generates a synchronous UUID when neither response id is available', () => {
    const messageList = makeList();
    const recorded = recordTerminalErrorMessage({ messageList, error: new Error('model exploded') });

    expect(recorded?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('appends the error part after existing partial parts on the same record', () => {
    const messageList = makeListWithPartialAttempt('attempt-1', [
      { type: 'text', text: 'partial answer' },
      { type: 'reasoning', text: 'partial reasoning' },
    ] as MastraDBMessage['content']['parts']);

    recordTerminalErrorMessage({
      messageList,
      attemptId: 'attempt-1',
      activeId: 'attempt-1',
      error: new Error('model exploded'),
    });

    const assistants = messageList.get.all.db().filter(message => message.role === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.content?.parts.map(part => part.type)).toEqual(['text', 'reasoning', 'error']);
    expect(errorPartsOf(assistants[0])).toMatchObject([
      { type: 'error', error: { name: 'Error', message: 'model exploded' } },
    ]);
  });

  it('attaches to the attempt record after the response id was rotated, without splitting it', () => {
    const messageList = makeListWithPartialAttempt('attempt-1', [
      { type: 'text', text: 'partial answer' },
    ] as MastraDBMessage['content']['parts']);

    recordTerminalErrorMessage({
      messageList,
      attemptId: 'attempt-1',
      activeId: 'rotated-2',
      error: new Error('model exploded'),
    });

    const assistants = messageList.get.all.db().filter(message => message.role === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.id).toBe('attempt-1');
    expect(assistants[0]?.content?.parts.map(part => part.type)).toEqual(['text', 'error']);
  });

  it('never falls back to an unrelated last assistant message', () => {
    const messageList = makeList();
    messageList.add('earlier question', 'input');
    messageList.add(
      {
        id: 'older-assistant',
        role: 'assistant',
        createdAt: new Date(Date.now() - 1000),
        content: { format: 2, parts: [{ type: 'text', text: 'earlier answer' }] },
      },
      'response',
    );
    messageList.add('what is the weather?', 'input');

    recordTerminalErrorMessage({
      messageList,
      attemptId: 'attempt-1',
      activeId: 'attempt-1',
      error: new Error('model exploded'),
    });

    const all = messageList.get.all.db();
    const older = all.find(message => message.id === 'older-assistant');
    expect(errorPartsOf(older)).toEqual([]);

    const created = all.find(message => message.id === 'attempt-1');
    expect(created?.role).toBe('assistant');
    expect(errorPartsOf(created)).toHaveLength(1);
  });

  it('records once when called repeatedly for the same attempt', () => {
    const messageList = makeListWithPartialAttempt('attempt-1', [
      { type: 'text', text: 'partial answer' },
    ] as MastraDBMessage['content']['parts']);

    const first = recordTerminalErrorMessage({
      messageList,
      attemptId: 'attempt-1',
      activeId: 'attempt-1',
      error: new Error('model exploded'),
    });
    const second = recordTerminalErrorMessage({
      messageList,
      attemptId: 'attempt-1',
      activeId: 'attempt-1',
      error: new Error('model exploded'),
    });

    const assistants = messageList.get.all.db().filter(message => message.role === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(errorPartsOf(assistants[0])).toHaveLength(1);
    expect(second).toBe(first);
  });

  it('does not duplicate the record in the list or in unsaved messages', () => {
    const messageList = makeListWithPartialAttempt('attempt-1', [
      { type: 'text', text: 'partial answer' },
    ] as MastraDBMessage['content']['parts']);

    recordTerminalErrorMessage({
      messageList,
      attemptId: 'attempt-1',
      activeId: 'attempt-1',
      error: new Error('model exploded'),
    });

    const drained = messageList.drainUnsavedMessages();
    const drainedIds = drained.map(message => message.id);
    expect(drainedIds.filter(id => id === 'attempt-1')).toHaveLength(1);
    expect(drained.find(message => message.id === 'attempt-1')?.content?.parts.map(part => part.type)).toEqual([
      'text',
      'error',
    ]);
  });

  it('re-registers an already flushed attempt so the error part still persists', () => {
    const messageList = makeListWithPartialAttempt('attempt-1', [
      { type: 'text', text: 'partial answer' },
    ] as MastraDBMessage['content']['parts']);

    // Simulate a debounced mid-run flush draining the partial output first.
    expect(messageList.drainUnsavedMessages().map(message => message.id)).toContain('attempt-1');

    recordTerminalErrorMessage({
      messageList,
      attemptId: 'attempt-1',
      activeId: 'attempt-1',
      error: new Error('model exploded'),
    });

    const drainedAgain = messageList.drainUnsavedMessages();
    expect(drainedAgain.map(message => message.id)).toEqual(['attempt-1']);
    expect(drainedAgain[0]?.content?.parts.map(part => part.type)).toEqual(['text', 'error']);
  });

  it('stays safe when both ids are missing', () => {
    const messageList = makeList();
    messageList.add('what is the weather?', 'input');

    const recorded = recordTerminalErrorMessage({ messageList, error: new Error('model exploded') });

    const assistants = messageList.get.all.db().filter(message => message.role === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.id).toBeTruthy();
    expect(errorPartsOf(assistants[0])).toMatchObject([
      { type: 'error', error: { name: 'Error', message: 'model exploded' } },
    ]);
    expect(recorded).toBe(assistants[0]);
  });

  it('does not replace an existing non-assistant record that owns the id', () => {
    const messageList = makeList();
    messageList.add(
      {
        id: 'attempt-1',
        role: 'user',
        createdAt: new Date(),
        content: { format: 2, parts: [{ type: 'text', text: 'a user turn' }] },
      },
      'input',
    );

    recordTerminalErrorMessage({
      messageList,
      attemptId: 'attempt-1',
      activeId: 'attempt-1',
      error: new Error('model exploded'),
    });

    const all = messageList.get.all.db();
    expect(all).toHaveLength(2);
    expect(all[0]?.role).toBe('user');
    expect(all[0]?.content?.parts).toEqual([{ type: 'text', text: 'a user turn', createdAt: expect.any(Number) }]);
    expect(all[1]?.role).toBe('assistant');
    expect(errorPartsOf(all[1])).toHaveLength(1);
  });

  it('stores only a JSON-safe name/message/status payload', () => {
    const messageList = makeListWithPartialAttempt('attempt-1', []);
    const error = Object.assign(new Error('boom'), {
      statusCode: 500,
      cause: new Error('inner'),
      toJSON: () => ({ name: 'LIED', message: 'LIED' }),
    });
    (error as Error & { self?: unknown }).self = error;

    recordTerminalErrorMessage({ messageList, attemptId: 'attempt-1', activeId: 'attempt-1', error });

    const serialized = JSON.stringify(messageList.serialize());
    expect(() => JSON.parse(serialized)).not.toThrow();

    const parsed = JSON.parse(serialized) as { messages?: MastraDBMessage[] };
    const storedParts = (parsed.messages ?? [])
      .flatMap(message => message.content?.parts ?? [])
      .filter(part => part?.type === 'error') as MastraErrorPart[];

    expect(storedParts).toHaveLength(1);
    expect(storedParts[0]?.error).toEqual({ name: 'Error', message: 'boom', statusCode: 500 });
    expect(Object.keys(storedParts[0]?.error ?? {})).toEqual(['name', 'message', 'statusCode']);
    expect(serialized).not.toContain('LIED');
    expect(serialized).not.toContain('inner');
  });
});
