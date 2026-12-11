import type { HookMessage } from '../contracts.js';

// Hook payloads built by hand in the shapes OpenCode produces in
// packages/core/src/session/runner/to-llm-message.ts. They stand in for recorded `context`
// payloads until the contract harness records real ones.

/** A user row. */
export function user(id: string, text: string, metadata?: Record<string, unknown>): HookMessage {
  return { id, role: 'user', content: [{ type: 'text', text }], ...(metadata ? { metadata } : {}) };
}

/** A system update or any other id-less system message. */
export function systemUpdate(text: string): HookMessage {
  return { role: 'system', content: [{ type: 'text', text }] };
}

/** A tool message holding one local tool result, as OpenCode appends after the assistant row. */
export function toolResult(id: string, name: string, value: string): HookMessage {
  return { role: 'tool', content: [{ type: 'tool-result', id, name, result: { type: 'text', value } }] };
}

/** A tool message holding a failed local tool, in the shape `toolResult` builds for `status: 'error'`. */
export function toolError(id: string, name: string, message: string, output?: string): HookMessage {
  return {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        id,
        name,
        result: {
          type: 'error',
          value: {
            error: { type: 'tool.execution', message },
            content: output === undefined ? [] : [{ type: 'text', text: output }],
          },
        },
      },
    ],
  };
}

/**
 * Five steps of one turn: the user asks, the model reads a file, edits it and runs the tests in
 * one step (the test run fails), searches the web with a hosted tool after a system update, then
 * answers. The user follows up.
 */
export function toolLoop(): HookMessage[] {
  return [
    user('msg_01', 'The date test fails on CI. Fix it.'),
    {
      id: 'msg_02',
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'Need to read the test first.', providerMetadata: { anthropic: { signature: 'sig' } } },
        { type: 'text', text: 'Reading the test.' },
        { type: 'tool-call', id: 'call_read', name: 'read', input: { filePath: 'src/date.test.ts' } },
      ],
    },
    toolResult('call_read', 'read', "expect(format(d)).toBe('2026-12-11')"),
    {
      id: 'msg_03',
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          id: 'call_edit',
          name: 'edit',
          input: { filePath: 'src/date.ts', oldString: 'getDate', newString: 'getUTCDate' },
        },
        { type: 'tool-call', id: 'call_test', name: 'bash', input: { command: 'pnpm test' } },
      ],
    },
    toolResult('call_edit', 'edit', 'Edit applied.'),
    toolError('call_test', 'bash', 'Command exited with code 1', 'FAIL src/date.test.ts'),
    systemUpdate('<system-reminder>The user changed the working directory.</system-reminder>'),
    {
      id: 'msg_04',
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'srv_search', name: 'web_search', input: { query: 'getUTCDate' }, providerExecuted: true },
        {
          type: 'tool-result',
          id: 'srv_search',
          name: 'web_search',
          result: { type: 'json', value: [{ url: 'https://developer.mozilla.org', title: 'getUTCDate' }] },
          providerExecuted: true,
        },
        { type: 'text', text: 'The test used local time. It now uses UTC and passes.' },
      ],
    },
    user('msg_05', 'Also check the time zone in the CI config.'),
  ];
}
