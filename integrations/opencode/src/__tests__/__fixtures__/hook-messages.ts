import type { SessionRequestMessage } from '@opencode/plugin/promise/session';

// Hand-built hook payloads in the shapes of core/src/session/runner/to-llm-message.ts.

export function user(id: string, text: string, metadata?: Record<string, unknown>): SessionRequestMessage {
  return { id, role: 'user', content: [{ type: 'text', text }], ...(metadata ? { metadata } : {}) };
}

function systemUpdate(text: string): SessionRequestMessage {
  return { role: 'system', content: [{ type: 'text', text }] };
}

export function toolResult(id: string, name: string, value: string): SessionRequestMessage {
  return { role: 'tool', content: [{ type: 'tool-result', id, name, result: { type: 'text', value } }] };
}

function toolError(id: string, name: string, message: string, output?: string): SessionRequestMessage {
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

// One turn: read, edit plus a failing test run, a system update, a hosted search, an answer, a follow-up.
export function toolLoop(): SessionRequestMessage[] {
  return [
    user('msg_01', 'The date test fails on CI. Fix it.'),
    {
      id: 'msg_02',
      role: 'assistant',
      content: [
        {
          type: 'reasoning',
          text: 'Need to read the test first.',
          providerMetadata: { anthropic: { signature: 'sig' } },
        },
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
        {
          type: 'tool-call',
          id: 'srv_search',
          name: 'web_search',
          input: { query: 'getUTCDate' },
          providerExecuted: true,
        },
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
