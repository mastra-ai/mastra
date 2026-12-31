import { Container } from '@earendil-works/pi-tui';
import { describe, expect, it, vi } from 'vitest';

import type { TUIState } from '../../state.js';
import {
  describeSuspension,
  EMPTY_STRING_CHOICE,
  getFieldChoices,
  getResumeForm,
  handleGenericSuspension,
  parseFieldAnswer,
  resolveChoice,
  resolveResumeSchema,
  SKIP_CHOICE,
} from '../suspension-prompt.js';
import type { EventHandlerContext } from '../types.js';

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

function createCtx() {
  const listeners = new Set<(event: any) => void>();
  const state = {
    chatContainer: new Container(),
    // The JSON input is a multiline editor, which reads the terminal size.
    ui: { requestRender: vi.fn(), terminal: { rows: 40, columns: 100 } },
    pendingInlineQuestions: [] as Array<() => void>,
    pendingTools: new Map(),
    activeInlineQuestion: undefined,
    session: {
      respondToToolSuspension: vi.fn(async () => {}),
      abort: vi.fn(),
      subscribe: vi.fn((listener: (event: any) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
    },
  } as unknown as TUIState;
  const ctx = { state, showError: vi.fn() } as unknown as EventHandlerContext;
  const emit = (event: unknown) => listeners.forEach(listener => listener(event));
  const screen = () => stripAnsi(state.chatContainer.render(100).join('\n'));
  const type = (text: string) => {
    for (const char of text) state.activeInlineQuestion!.handleInput(char);
    state.activeInlineQuestion!.handleInput('\r');
  };
  return { ctx, state, emit, screen, type };
}

describe('resume schema -> prompt', () => {
  it('prefers the schema inside the payload, then the event schema', () => {
    const inPayload = { type: 'object', properties: { a: { type: 'string' } } };
    const onEvent = { type: 'object', properties: { b: { type: 'string' } } };
    expect(resolveResumeSchema({ resumeSchema: inPayload }, JSON.stringify(onEvent))).toEqual(inPayload);
    expect(resolveResumeSchema({ resumeSchema: JSON.stringify(inPayload) }, undefined)).toEqual(inPayload);
    expect(resolveResumeSchema({ question: 'x' }, JSON.stringify(onEvent))).toEqual(onEvent);
    expect(resolveResumeSchema(undefined, 'not json')).toBeUndefined();
  });

  it.each([
    {
      name: 'string, number, integer, boolean and enum fields',
      schema: {
        type: 'object',
        properties: {
          color: { type: 'string', description: 'Any color' },
          size: { type: 'number' },
          count: { type: 'integer' },
          ok: { type: 'boolean' },
          tier: { enum: ['low', 'high'] },
          note: { type: ['string', 'null'] },
        },
        required: ['color', 'tier'],
      },
      expected: {
        kind: 'fields',
        fields: [
          { name: 'color', kind: 'string', required: true, description: 'Any color' },
          { name: 'size', kind: 'number', required: false },
          { name: 'count', kind: 'integer', required: false },
          { name: 'ok', kind: 'boolean', values: [true, false], required: false },
          { name: 'tier', kind: 'enum', values: ['low', 'high'], required: true },
          { name: 'note', kind: 'string', required: false },
        ],
      },
    },
    {
      name: 'a nested object field',
      schema: { type: 'object', properties: { a: { type: 'object', properties: {} } } },
      expected: { kind: 'json' },
    },
    {
      name: 'an array field',
      schema: { type: 'object', properties: { a: { type: 'array' } } },
      expected: { kind: 'json' },
    },
    {
      name: 'a union field',
      schema: { type: 'object', properties: { a: { anyOf: [{ type: 'string' }] } } },
      expected: { kind: 'json' },
    },
    { name: 'a non-object schema', schema: { type: 'string' }, expected: { kind: 'json' } },
    { name: 'an object without properties', schema: { type: 'object', properties: {} }, expected: { kind: 'json' } },
    { name: 'no schema', schema: undefined, expected: { kind: 'json' } },
  ])('maps $name', ({ schema, expected }) => {
    expect(getResumeForm(schema as Record<string, unknown> | undefined)).toMatchObject(expected);
  });

  it('reads answers by field kind', () => {
    const field = (kind: any, extra: object = {}) => ({ name: 'f', kind, required: true, ...extra });
    expect(parseFieldAnswer(field('number'), '2.5')).toEqual({ value: 2.5 });
    expect(parseFieldAnswer(field('number'), 'abc')).toHaveProperty('error');
    expect(parseFieldAnswer(field('integer'), '2.5')).toHaveProperty('error');
    expect(parseFieldAnswer(field('boolean', { values: [true, false] }), 'false')).toEqual({ value: false });
    expect(parseFieldAnswer(field('enum', { values: [1, 2] }), '2')).toEqual({ value: 2 });
    // An empty answer is "" for a required string, leaves an optional field out, and is missing otherwise.
    expect(parseFieldAnswer(field('string'), '')).toEqual({ value: '' });
    expect(parseFieldAnswer({ ...field('string'), required: false }, '')).toEqual({ omit: true });
    expect(parseFieldAnswer({ ...field('string'), required: false }, '""')).toEqual({ value: '' });
    // A required string takes `""` literally: an empty answer already sends the empty string.
    expect(parseFieldAnswer(field('string'), '""')).toEqual({ value: '""' });
    expect(parseFieldAnswer(field('number'), '')).toEqual({ error: 'f is required' });
    expect(parseFieldAnswer({ ...field('number'), required: false }, ' ')).toEqual({ omit: true });
    expect(parseFieldAnswer(field('enum', { values: ['a'] }), '')).toEqual({ error: 'f is required' });
  });

  it('puts a skip choice first only for optional select fields', () => {
    const field = (required: boolean, values: Array<string | number | boolean>) =>
      ({ name: 'f', kind: 'enum', values, required }) as const;
    expect(getFieldChoices(field(false, ['a', 2]))).toMatchObject({
      labels: [SKIP_CHOICE, 'a', '2'],
      skipLabel: SKIP_CHOICE,
    });
    expect(getFieldChoices(field(true, ['a', 2]))?.labels).toEqual(['a', '2']);
    expect(getFieldChoices(field(true, ['a', 2]))?.skipLabel).toBeUndefined();
    expect(getFieldChoices({ name: 'f', kind: 'string', required: false })).toBeUndefined();
  });

  it('gives every choice a unique label that resolves to its exact value', () => {
    const field = (required: boolean, values: Array<string | number | boolean>) =>
      ({ name: 'f', kind: 'enum', values, required }) as const;
    // A value spelled like the skip choice keeps its label; the skip choice takes one no value has.
    const skip = getFieldChoices(field(false, [SKIP_CHOICE, `${SKIP_CHOICE} #2`]))!;
    expect(skip.labels).toEqual([`${SKIP_CHOICE} #3`, SKIP_CHOICE, `${SKIP_CHOICE} #2`]);
    expect(resolveChoice(skip, `${SKIP_CHOICE} #3`)).toEqual({ omit: true });
    expect(resolveChoice(skip, SKIP_CHOICE)).toEqual({ value: SKIP_CHOICE });

    // The empty string gets a readable label, disambiguated from a value that already uses it.
    const values = [EMPTY_STRING_CHOICE, '', ' padded ', 1, '1', true];
    const empty = getFieldChoices(field(true, values))!;
    expect(empty.labels).toEqual([EMPTY_STRING_CHOICE, `${EMPTY_STRING_CHOICE} #2`, ' padded ', '1', '1 #2', 'true']);
    expect(empty.labels.map(label => resolveChoice(empty, label))).toEqual(values.map(value => ({ value })));
  });

  it('sends an enum with null or non-scalar values to the JSON form', () => {
    const schema = (values: unknown[]) => ({ type: 'object', properties: { tier: { enum: values } } });
    expect(getResumeForm(schema(['low', 'high', null]))).toMatchObject({ kind: 'json' });
    expect(getResumeForm(schema([{ a: 1 }, 'low']))).toMatchObject({ kind: 'json' });
    expect(getResumeForm(schema([1, true, 'low']))).toMatchObject({
      kind: 'fields',
      fields: [{ name: 'tier', kind: 'enum', values: [1, true, 'low'] }],
    });
  });

  it('describes a Code Mode suspension by its nested tool and that tool own payload', () => {
    const lines = describeSuspension('execute', {
      type: 'code-mode-suspended',
      checkpoint: 'cp',
      call: { key: 'k', tool: 'askHuman' },
      suspendPayload: { question: 'Pick a color for Mug' },
      resumeSchema: { type: 'object' },
    }).map(stripAnsi);
    expect(lines).toEqual(['askHuman is waiting for input (in execute)', 'question: Pick a color for Mug']);
    expect(describeSuspension('deploy', 'Confirm the deploy').map(stripAnsi)).toEqual([
      'deploy is waiting for input',
      'Confirm the deploy',
    ]);
  });
});

describe('handleGenericSuspension', () => {
  const codeModePayload = {
    type: 'code-mode-suspended',
    checkpoint: 'cp',
    call: { key: 'k', tool: 'askHuman' },
    suspendPayload: { question: 'Pick a color for Mug' },
    resumeSchema: {
      type: 'object',
      properties: { color: { type: 'string' }, size: { type: 'integer' }, shade: { enum: ['light', 'dark'] } },
      required: ['color', 'size', 'shade'],
    },
  };

  it('asks one field at a time and resumes with the object', async () => {
    const { ctx, state, screen, type } = createCtx();
    const done = handleGenericSuspension(ctx, 'call-1', 'execute', codeModePayload);

    expect(screen()).toContain('askHuman is waiting for input (in execute)');
    expect(screen()).toContain('question: Pick a color for Mug');
    expect(screen()).toContain('Esc to cancel the run');
    type('teal');
    type('');
    expect(screen()).toContain('size is required');
    type('2');
    // The enum field is a list: move to the second option and pick it.
    state.activeInlineQuestion!.handleInput('\x1b[B');
    state.activeInlineQuestion!.handleInput('\r');
    await done;

    expect(state.session.respondToToolSuspension).toHaveBeenCalledWith({
      toolCallId: 'call-1',
      resumeData: { color: 'teal', size: 2, shade: 'dark' },
    });
    await vi.waitFor(() => expect(state.activeInlineQuestion).toBeUndefined());
  });

  it.each([
    { name: 'required, empty', required: ['note'], answer: '', expected: { note: '' } },
    { name: 'optional, empty (left out)', required: [], answer: '', expected: {} },
    { name: 'optional, explicit ""', required: [], answer: '""', expected: { note: '' } },
  ])('string field $name', async ({ required, answer, expected }) => {
    const { ctx, state, type, screen } = createCtx();
    const done = handleGenericSuspension(
      ctx,
      'call-6',
      'note',
      {},
      {
        type: 'object',
        properties: { note: { type: 'string' } },
        required,
      },
    );
    // Only an optional string field mentions how to send an empty string.
    expect(screen().includes('type "" for an empty string')).toBe(required.length === 0);
    type(answer);
    await done;
    const [[{ resumeData }]] = (state.session.respondToToolSuspension as any).mock.calls;
    expect({ ...resumeData }).toStrictEqual(expected);
  });

  it.each([
    {
      name: 'optional enum, Enter on the default (skip)',
      property: { enum: ['low', 'high'] },
      required: [],
      keys: [],
      expected: {},
    },
    {
      name: 'optional boolean, Enter on the default (skip)',
      property: { type: 'boolean' },
      required: [],
      keys: [],
      expected: {},
    },
    {
      name: 'optional enum, a chosen value',
      property: { enum: ['low', 'high'] },
      required: [],
      keys: ['\x1b[B'],
      expected: { pick: 'low' },
    },
    {
      name: 'optional boolean, a chosen value',
      property: { type: 'boolean' },
      required: [],
      keys: ['\x1b[B', '\x1b[B'],
      expected: { pick: false },
    },
    {
      name: 'required enum, Enter on the first value',
      property: { enum: ['low', 'high'] },
      required: ['pick'],
      keys: [],
      expected: { pick: 'low' },
    },
    {
      name: 'required boolean, Enter on the first value',
      property: { type: 'boolean' },
      required: ['pick'],
      keys: [],
      expected: { pick: true },
    },
  ])('select field: $name', async ({ property, required, keys, expected }) => {
    const { ctx, state, screen } = createCtx();
    const done = handleGenericSuspension(
      ctx,
      'call-9',
      'pick',
      {},
      {
        type: 'object',
        properties: { pick: property },
        required,
      },
    );
    // Only an optional field offers to leave it out.
    expect(screen().includes('Skip (leave out)')).toBe(required.length === 0);
    for (const key of keys) state.activeInlineQuestion!.handleInput(key);
    state.activeInlineQuestion!.handleInput('\r');
    await done;
    const [[{ resumeData }]] = (state.session.respondToToolSuspension as any).mock.calls;
    expect({ ...resumeData }).toStrictEqual(expected);
  });

  it.each([
    { name: 'the skip choice leaves the field out', keys: [], expected: {} },
    { name: 'the value with the same text is sent', keys: ['\x1b[B'], expected: { pick: 'Skip (leave out)' } },
  ])('optional enum with a value spelled like the skip choice: $name', async ({ keys, expected }) => {
    const { ctx, state, screen } = createCtx();
    const done = handleGenericSuspension(
      ctx,
      'call-10',
      'pick',
      {},
      {
        type: 'object',
        properties: { pick: { enum: ['Skip (leave out)', 'other'] } },
      },
    );
    expect(screen()).toContain('Skip (leave out) #2');
    for (const key of keys) state.activeInlineQuestion!.handleInput(key);
    state.activeInlineQuestion!.handleInput('\r');
    await done;
    const [[{ resumeData }]] = (state.session.respondToToolSuspension as any).mock.calls;
    expect({ ...resumeData }).toStrictEqual(expected);
  });

  it.each([
    // Optional lists put the skip choice first, so `''` is the second row there.
    { name: 'optional, the empty string', required: [], keys: ['\x1b[B'], expected: { pick: '' } },
    { name: 'optional, a padded value', required: [], keys: ['\x1b[B', '\x1b[B'], expected: { pick: '  spaced  ' } },
    { name: 'optional, skip', required: [], keys: [], expected: {} },
    { name: 'required, the empty string', required: ['pick'], keys: [], expected: { pick: '' } },
    { name: 'required, a padded value', required: ['pick'], keys: ['\x1b[B'], expected: { pick: '  spaced  ' } },
  ])('enum with an empty and a padded value: $name', async ({ required, keys, expected }) => {
    const { ctx, state, screen } = createCtx();
    const done = handleGenericSuspension(
      ctx,
      'call-11',
      'pick',
      {},
      {
        type: 'object',
        properties: { pick: { enum: ['', '  spaced  '] } },
        required,
      },
    );
    expect(screen()).toContain('"" (empty string)');
    for (const key of keys) state.activeInlineQuestion!.handleInput(key);
    state.activeInlineQuestion!.handleInput('\r');
    await done;
    const [[{ resumeData }]] = (state.session.respondToToolSuspension as any).mock.calls;
    expect({ ...resumeData }).toStrictEqual(expected);
  });

  it('keeps a field named __proto__ as an own property of the answer', async () => {
    const { ctx, state, type } = createCtx();
    // Parsed from JSON, as a schema arrives: an object literal would set the prototype instead.
    const schema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}');
    const done = handleGenericSuspension(ctx, 'call-7', 'proto', {}, schema);
    type('x');
    await done;
    const [[{ resumeData }]] = (state.session.respondToToolSuspension as any).mock.calls;
    expect(Object.prototype.hasOwnProperty.call(resumeData, '__proto__')).toBe(true);
    expect(JSON.stringify(resumeData)).toBe('{"__proto__":"x"}');
  });

  it('keeps the prompt until the answer is accepted, and brings the form back if it is refused', async () => {
    const { ctx, state, screen, type } = createCtx();
    let reject!: (error: Error) => void;
    (state.session.respondToToolSuspension as any).mockImplementationOnce(
      () => new Promise((_resolve, rejectResume) => (reject = rejectResume)),
    );
    const done = handleGenericSuspension(ctx, 'call-8', 'execute', codeModePayload);
    type('teal');
    type('2');
    state.activeInlineQuestion!.handleInput('\r');
    // The queue moves on, but the answered prompt keeps the slot while the resume is in flight.
    await done;
    const answered = state.activeInlineQuestion;
    expect(answered).toBeDefined();

    reject(new Error('resume refused'));
    await vi.waitFor(() => expect(ctx.showError).toHaveBeenCalledWith('Failed to resume execute: resume refused'));
    // The form starts over from the schema's first field, showing the error.
    expect(state.activeInlineQuestion).not.toBe(answered);
    expect(screen()).toContain('Failed to resume execute: resume refused');
    expect(screen()).toContain('color (string)');
    expect(screen()).not.toContain('teal');

    type('blue');
    type('3');
    state.activeInlineQuestion!.handleInput('\r');
    await vi.waitFor(() => expect(state.activeInlineQuestion).toBeUndefined());
    expect(state.session.respondToToolSuspension).toHaveBeenLastCalledWith({
      toolCallId: 'call-8',
      resumeData: { color: 'blue', size: 3, shade: 'light' },
    });
  });

  it('falls back to a JSON input validated with JSON.parse', async () => {
    const { ctx, state, screen, type } = createCtx();
    const done = handleGenericSuspension(
      ctx,
      'call-2',
      'deploy',
      { reason: 'confirm' },
      JSON.stringify({ type: 'object', properties: { targets: { type: 'array' } } }),
    );
    expect(screen()).toContain('Resume data (JSON)');
    type('{bad');
    expect(screen()).toContain('Not valid JSON');
    type('{"targets":["eu"]}');
    await done;
    expect(state.session.respondToToolSuspension).toHaveBeenCalledWith({
      toolCallId: 'call-2',
      resumeData: { targets: ['eu'] },
    });
  });

  it('stops the run on Esc without resuming the tool', async () => {
    const { ctx, state } = createCtx();
    const done = handleGenericSuspension(ctx, 'call-3', 'execute', codeModePayload);
    state.activeInlineQuestion!.handleInput('\x1b');
    await done;
    expect(state.session.abort).toHaveBeenCalled();
    expect(state.session.respondToToolSuspension).not.toHaveBeenCalled();
  });

  it('retracts the prompt when the suspension is cancelled', async () => {
    const { ctx, state, emit } = createCtx();
    const done = handleGenericSuspension(ctx, 'call-4', 'execute', codeModePayload);
    emit({ type: 'tool_suspension_cancelled', toolCallId: 'call-4' });
    await done;
    expect(state.activeInlineQuestion).toBeUndefined();
    expect(state.session.respondToToolSuspension).not.toHaveBeenCalled();
  });

  it('waits for an open prompt, then takes its turn', async () => {
    const { ctx, state, type } = createCtx();
    const first = handleGenericSuspension(
      ctx,
      'a',
      'one',
      'first',
      JSON.stringify({ type: 'object', properties: { x: { type: 'string' } } }),
    );
    const second = handleGenericSuspension(
      ctx,
      'b',
      'two',
      'second',
      JSON.stringify({ type: 'object', properties: { y: { type: 'string' } } }),
    );
    expect(state.pendingInlineQuestions).toHaveLength(1);
    type('1');
    await first;
    // The second prompt takes the slot once the first answer is accepted.
    await vi.waitFor(() => expect(state.pendingInlineQuestions).toHaveLength(0));
    type('2');
    await second;
    expect(state.session.respondToToolSuspension).toHaveBeenNthCalledWith(1, {
      toolCallId: 'a',
      resumeData: { x: '1' },
    });
    expect(state.session.respondToToolSuspension).toHaveBeenNthCalledWith(2, {
      toolCallId: 'b',
      resumeData: { y: '2' },
    });
  });
});
