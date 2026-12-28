import { describe, expect, it } from 'vitest';
import type { MastraDBMessage, MastraMessagePart } from '../message-list';
import { buildPromptSuggestionTranscript } from './transcript';

let createdAt = Date.parse('2026-01-01T00:00:00Z');

function message(
  id: string,
  role: MastraDBMessage['role'],
  parts: MastraMessagePart[],
  metadata?: Record<string, unknown>,
) {
  createdAt += 1_000;
  return {
    id,
    role,
    createdAt: new Date(createdAt),
    threadId: 'thread-1',
    resourceId: 'user-1',
    content: { format: 2, parts, ...(metadata ? { metadata } : {}) },
  } as MastraDBMessage;
}

const text = (value: string): MastraMessagePart => ({ type: 'text', text: value });
const tool = (toolName: string, state: 'call' | 'result' | 'output-error' | 'output-denied'): MastraMessagePart =>
  ({
    type: 'tool-invocation',
    toolInvocation: {
      toolCallId: `${toolName}-1`,
      toolName,
      args: {},
      state,
      result: state === 'result' ? {} : undefined,
    },
  }) as MastraMessagePart;

describe('buildPromptSuggestionTranscript', () => {
  it('writes the user and assistant turns the user saw, oldest first', () => {
    const transcript = buildPromptSuggestionTranscript(
      [
        message('u1', 'user', [
          text('Find flights to Lisbon'),
          { type: 'file', data: 'x', mimeType: 'image/png' } as MastraMessagePart,
        ]),
        message('a1', 'assistant', [
          { type: 'reasoning', reasoning: 'secret', details: [] } as MastraMessagePart,
          tool('searchFlights', 'result'),
        ]),
        message('a2', 'assistant', [text('I found two. Book the morning one?')]),
      ],
      12,
    );

    expect(transcript).toEqual({
      text: [
        'User: Find flights to Lisbon [attached a file]',
        'Assistant: I found two. Book the morning one? (used tools: searchFlights)',
      ].join('\n'),
      afterMessageId: 'a2',
    });
  });

  it('leaves out system reminders and other roles', () => {
    const transcript = buildPromptSuggestionTranscript(
      [
        message('u1', 'user', [text('Plan my week')]),
        message('r1', 'user', [text('<system-reminder>AGENTS.md changed</system-reminder>')]),
        message('s1', 'system', [text('Be brief')]),
        message('a1', 'assistant', [text('Done. Add the gym?')]),
      ],
      12,
    );

    expect(transcript?.text).toBe('User: Plan my week\nAssistant: Done. Add the gym?');
  });

  it("follows the agent's reply, not the report of a failed completion check after it", () => {
    const transcript = buildPromptSuggestionTranscript(
      [
        message('u1', 'user', [text('Fix the build')]),
        message('a1', 'assistant', [text('The build passes. Should I push?')]),
        message('check', 'assistant', [text('Completion Check Results: NOT COMPLETE')], {
          mode: 'stream',
          completionResult: { passed: false, suppressFeedback: false },
        }),
      ],
      12,
    );

    expect(transcript).toEqual({
      text: 'User: Fix the build\nAssistant: The build passes. Should I push?',
      afterMessageId: 'a1',
    });
  });

  it('reads what the user typed in an agent-controller session, which stores it as a signal', () => {
    const transcript = buildPromptSuggestionTranscript(
      [
        message('s1', 'signal', [text('Plan a weekend in Lisbon')], {
          signal: { id: 's1', type: 'user', tagName: 'user' },
        }),
        message('s2', 'signal', [text('<task-state>2 open</task-state>')], {
          signal: { id: 's2', type: 'state', tagName: 'task-state' },
        }),
        message('a1', 'assistant', [text('Two days or three?')]),
      ],
      12,
    );

    expect(transcript?.text).toBe('User: Plan a weekend in Lisbon\nAssistant: Two days or three?');
  });

  it('returns null while the thread is not waiting on the user', () => {
    const user = message('u1', 'user', [text('Deploy it')]);
    // The user spoke last.
    expect(buildPromptSuggestionTranscript([user], 12)).toBeNull();
    // A tool call still waits for approval.
    expect(
      buildPromptSuggestionTranscript(
        [user, message('a1', 'assistant', [text('Deploying'), tool('deploy', 'call')])],
        12,
      ),
    ).toBeNull();
    // The reply has no text.
    expect(
      buildPromptSuggestionTranscript([user, message('a1', 'assistant', [tool('deploy', 'result')])], 12),
    ).toBeNull();
    // Nobody asked anything.
    expect(buildPromptSuggestionTranscript([message('a1', 'assistant', [text('Hi! How can I help?')])], 12)).toBeNull();
  });

  it.each(['output-error', 'output-denied'] as const)('suggests after a reply whose tool call ended in %s', state => {
    const transcript = buildPromptSuggestionTranscript(
      [
        message('u1', 'user', [text("What's the weather in Paris?")]),
        message('a1', 'assistant', [tool('open-website', state), text("I can't reach a weather source right now.")]),
      ],
      12,
    );

    expect(transcript?.text).toBe(
      "User: What's the weather in Paris?\nAssistant: I can't reach a weather source right now. (used tools: open-website)",
    );
  });

  it('still suggests after a turn longer than the window, which cuts off the user message', () => {
    const tail = [
      message('a1', 'assistant', [tool('edit', 'result')]),
      message('a2', 'assistant', [text('Done. Run the tests?')]),
    ];
    // The whole thread is in view and nobody asked anything.
    expect(buildPromptSuggestionTranscript(tail, 12)).toBeNull();
    // Only the end of the thread is in view: the user spoke before it.
    expect(buildPromptSuggestionTranscript(tail, 12, { startsThread: false })?.text).toBe(
      'Assistant: Done. Run the tests? (used tools: edit)',
    );
  });

  it('keeps only the latest turns and the end of a long reply', () => {
    const transcript = buildPromptSuggestionTranscript(
      [
        message('u1', 'user', [text('first question')]),
        message('a1', 'assistant', [text('first answer')]),
        message('u2', 'user', [text('second question')]),
        message('a2', 'assistant', [text(`${'x'.repeat(3_000)} Want the summary?`)]),
      ],
      2,
    );

    expect(transcript?.text.startsWith('User: second question\nAssistant: …')).toBe(true);
    expect(transcript?.text.endsWith('Want the summary?')).toBe(true);
    expect(transcript?.text).not.toContain('first');
  });

  it('drops the oldest lines when the transcript is too long, but never the reply', () => {
    const messages: MastraDBMessage[] = [];
    for (let i = 0; i < 12; i++) {
      messages.push(message(`u${i}`, 'user', [text(`question ${i} ${'q'.repeat(990)}`)]));
      messages.push(message(`a${i}`, 'assistant', [text(`answer ${i} ${'a'.repeat(1_990)}`)]));
    }

    const transcript = buildPromptSuggestionTranscript(messages, 24)!;

    expect(transcript.text.length).toBeLessThanOrEqual(12_000);
    expect(transcript.text).not.toContain('question 0 ');
    expect(transcript.text).toContain('answer 11 ');
    expect(transcript.afterMessageId).toBe('a11');
  });
});
