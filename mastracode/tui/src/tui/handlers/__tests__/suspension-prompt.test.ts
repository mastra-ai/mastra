import { Container } from '@earendil-works/pi-tui';
import { describe, expect, it, vi } from 'vitest';

import type { TUIState } from '../../state.js';
import {
  describeSuspension,
  getResumeForm,
  handleGenericSuspension,
  parseFieldAnswer,
  resolveResumeSchema,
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
    expect(parseFieldAnswer(field('string'), '  ')).toHaveProperty('error');
    expect(parseFieldAnswer({ ...field('string'), required: false }, '')).toEqual({ omit: true });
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
      properties: { color: { type: 'string' }, shade: { enum: ['light', 'dark'] } },
      required: ['color', 'shade'],
    },
  };

  it('asks one field at a time and resumes with the object', async () => {
    const { ctx, state, screen, type } = createCtx();
    const done = handleGenericSuspension(ctx, 'call-1', 'execute', codeModePayload);

    expect(screen()).toContain('askHuman is waiting for input (in execute)');
    expect(screen()).toContain('question: Pick a color for Mug');
    expect(screen()).toContain('Esc to cancel the run');
    type('');
    expect(screen()).toContain('color is required');
    type('teal');
    // The enum field is a list: move to the second option and pick it.
    state.activeInlineQuestion!.handleInput('\x1b[B');
    state.activeInlineQuestion!.handleInput('\r');
    await done;

    expect(state.session.respondToToolSuspension).toHaveBeenCalledWith({
      toolCallId: 'call-1',
      resumeData: { color: 'teal', shade: 'dark' },
    });
    expect(state.activeInlineQuestion).toBeUndefined();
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
