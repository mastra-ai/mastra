import { describe, expect, it } from 'vitest';

import { latestAgentEdit } from './agent-edit';
import { initialTranscript, transcriptReducer } from '@/domains/chat/transcript/services/transcript';

type Event = Extract<Parameters<typeof transcriptReducer>[1], { type: 'event' }>['event'];

const run = (events: Event[]) =>
  events.reduce((state, event) => transcriptReducer(state, { type: 'event', event }), initialTranscript);

const edited = (events: Event[]) => {
  const { entries, lastEntryBeforeRun } = run(events);
  return latestAgentEdit(entries, lastEntryBeforeRun);
};

const reply = (id: string): Event => ({
  type: 'message_start',
  message: {
    id,
    role: 'assistant',
    createdAt: new Date(0),
    content: { format: 2, parts: [{ type: 'text', text: 'On it.' }] },
  },
});

const asked = (delivery: 'while-idle' | 'while-active'): Event => ({
  type: 'message_start',
  message: {
    id: 'asked',
    role: 'signal',
    createdAt: new Date(0),
    content: {
      format: 2,
      parts: [{ type: 'text', text: 'And now this.' }],
      metadata: { signal: { type: 'user', attributes: { delivery } } },
    },
  },
});

const writing = (argsText: string): Event[] => [
  { type: 'agent_start' },
  reply('a'),
  { type: 'tool_input_start', toolCallId: 'edit', toolName: 'string_replace_lsp' },
  { type: 'tool_input_delta', toolCallId: 'edit', argsTextDelta: argsText },
];

const finished: Event[] = [
  { type: 'tool_start', toolCallId: 'edit', toolName: 'write_file', args: { path: '/w/a.ts', content: 'a' } },
  { type: 'tool_end', toolCallId: 'edit', result: 'ok', isError: false },
];

describe('latestAgentEdit', () => {
  it('names the file only once its path is whole', () => {
    expect(edited(writing('{"path":"/w/src/use-ch'))).toBeUndefined();
    expect(edited(writing('{"path":"/w/src/use-chat.ts"'))?.path).toBe('/w/src/use-chat.ts');
  });

  it('waits for the whole old text, which says where the edit goes', () => {
    expect(edited(writing('{"path":"/w/a.ts","old_string":"const a'))?.text).toBeUndefined();
    expect(edited(writing('{"path":"/w/a.ts","old_string":"const a = 1;","new_string":"const a'))).toMatchObject({
      text: { kind: 'replace', oldText: 'const a = 1;', newText: 'const a' },
      typing: true,
    });
  });

  it('keeps the edit when its call starts and ends', () => {
    const args = { path: '/w/a.ts', old_string: 'a', new_string: 'b' };
    const events: Event[] = [
      ...writing(JSON.stringify(args)),
      { type: 'tool_start', toolCallId: 'edit', toolName: 'string_replace_lsp', args },
      { type: 'tool_end', toolCallId: 'edit', result: 'ok', isError: false },
    ];

    expect(edited(events)).toMatchObject({ toolCallId: 'edit', status: 'done', path: '/w/a.ts', typing: false });
  });

  it('goes to a later edit, and past calls that edit nothing', () => {
    const events: Event[] = [
      ...writing('{"path":"/w/a.ts"'),
      { type: 'tool_start', toolCallId: 'write', toolName: 'write_file', args: { path: '/w/b.ts', content: 'b' } },
      { type: 'tool_start', toolCallId: 'read', toolName: 'view', args: { path: '/w/c.ts' } },
    ];

    expect(edited(events)).toMatchObject({ path: '/w/b.ts', text: { kind: 'write', content: 'b' } });
  });

  it('forgets the run before this one', () => {
    expect(edited([...writing('{"path":"/w/a.ts"'), { type: 'agent_end' }, { type: 'agent_start' }])).toBeUndefined();
  });

  it('forgets what was edited before the last request when the start of the run was missed', () => {
    expect(edited([reply('a'), ...finished, asked('while-idle'), reply('b')])).toBeUndefined();
  });

  it('keeps the edit when the user steers the agent meanwhile', () => {
    expect(edited([reply('a'), ...finished, asked('while-active')])).toMatchObject({ path: '/w/a.ts' });
  });

  it('reads arguments a host streams on the message part itself', () => {
    const { entries } = run([
      {
        type: 'message_start',
        message: {
          id: 'managed',
          role: 'assistant',
          createdAt: new Date(0),
          content: {
            format: 2,
            parts: [
              {
                type: 'tool-invocation',
                toolInvocation: { state: 'partial-call', toolCallId: 'edit', toolName: 'write_file', args: {} },
                ...{ argsText: '{"path":"/w/new.ts","content":"export const a' },
              },
            ],
          },
        },
      },
    ]);

    expect(latestAgentEdit(entries, undefined)).toMatchObject({
      path: '/w/new.ts',
      text: { kind: 'write', content: 'export const a' },
      typing: true,
    });
  });
});
