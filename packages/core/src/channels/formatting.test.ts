/**
 * Tests for channels/formatting.ts
 *
 * All functions under test are pure (or near-pure) string-transformation utilities
 * with no I/O or async behaviour, so no mocking is required.
 *
 * The `formatToolRunning`, `formatToolResult`, `formatToolApproval`,
 * `formatToolApproved`, and `formatToolDenied` functions branch on a `useCards`
 * flag.  When `useCards` is false they return plain strings; when true they call
 * into the lazily-loaded Chat SDK via `chatModule()`.  The plain-text paths are
 * fully covered here.  The card paths require the Chat SDK to be initialised and
 * are integration-level concerns left to the channel integration tests.
 */
import type { CardElement } from 'chat';
import { describe, expect, it } from 'vitest';

import {
  formatArgsSummary,
  formatResult,
  formatTaskTitle,
  formatToolApproval,
  formatToolApproved,
  formatToolDenied,
  formatToolHeader,
  formatToolResult,
  formatToolRunning,
  offersToolResume,
  parseToolResumeActionId,
  pauseTagOf,
  stripToolPrefix,
  tagToolResumeButtons,
  toolResumeButton,
  untagToolResumeButtons,
} from './formatting';

// ---------------------------------------------------------------------------
// stripToolPrefix
// ---------------------------------------------------------------------------

describe('stripToolPrefix', () => {
  it.each([
    ['strips the mastra_workspace_ prefix', 'mastra_workspace_search', 'search'],
    ['strips only the first matching prefix', 'mastra_workspace_mastra_workspace_nested', 'mastra_workspace_nested'],
    ['returns the name unchanged when no prefix matches', 'my_custom_tool', 'my_custom_tool'],
    ['returns an empty string unchanged', '', ''],
    ['does not strip partial prefix matches', 'mastra_work', 'mastra_work'],
    ['handles a name that is exactly the prefix', 'mastra_workspace_', ''],
  ] as const)('%s', (_title, input, expected) => {
    expect(stripToolPrefix(input)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// formatArgsSummary
// ---------------------------------------------------------------------------

describe('formatArgsSummary', () => {
  it('returns the first string value for a simple object', () => {
    expect(formatArgsSummary({ query: 'hello world' })).toBe('hello world');
  });

  it('truncates values longer than 35 characters', () => {
    const longValue = 'a'.repeat(40);
    const result = formatArgsSummary({ key: longValue });
    expect(result).toHaveLength(36); // 35 + ellipsis character
    expect(result.endsWith('…')).toBe(true);
  });

  it('does not truncate values of exactly 35 characters', () => {
    const value = 'a'.repeat(35);
    const result = formatArgsSummary({ key: value });
    expect(result).toBe(value);
  });

  it('serialises a non-string first value as JSON', () => {
    const result = formatArgsSummary({ count: 42 });
    expect(result).toBe('42');
  });

  it('skips the __mastraMetadata key', () => {
    const result = formatArgsSummary({ __mastraMetadata: 'internal', query: 'visible' });
    expect(result).toBe('visible');
  });

  it.each([
    ['skips null values', null],
    ['skips false values', false],
    ['skips empty string values', ''],
  ] as const)('%s', (_title, a) => {
    const result = formatArgsSummary({ a, b: 'shown' });
    expect(result).toBe('shown');
  });

  it('returns an empty string for an empty object', () => {
    expect(formatArgsSummary({})).toBe('');
  });

  it('returns an empty string when all values are filtered out', () => {
    expect(formatArgsSummary({ a: null, b: false, c: '' })).toBe('');
  });

  it('accepts a JSON string and parses it', () => {
    const result = formatArgsSummary(JSON.stringify({ query: 'parsed' }));
    expect(result).toBe('parsed');
  });

  it('returns an empty string for a non-object primitive', () => {
    expect(formatArgsSummary(42)).toBe('');
    expect(formatArgsSummary(true)).toBe('');
  });

  it('returns an empty string for null', () => {
    expect(formatArgsSummary(null)).toBe('');
  });

  it('returns an empty string when the input is invalid JSON string', () => {
    expect(formatArgsSummary('not json {')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// formatTaskTitle
// ---------------------------------------------------------------------------

describe('formatTaskTitle', () => {
  it('reads the description from JSON-string args too', () => {
    // ToolTracker hands over whatever the model emitted, which can still be
    // the raw JSON string; the description must not be lost on that path.
    expect(
      formatTaskTitle(
        'execute_command',
        'ls -la /workspace',
        JSON.stringify({ command: 'ls -la /workspace', description: 'Listing files in /workspace' }),
      ),
    ).toBe('Listing files in /workspace');
    expect(formatTaskTitle('execute_command', 'ls', '{not json')).toBe('execute_command ls');
  });

  it('uses the description alone when the tool provides one', () => {
    expect(
      formatTaskTitle('execute_command', 'ls -la /workspace', {
        command: 'ls -la /workspace',
        description: 'Listing files in /workspace',
      }),
    ).toBe('Listing files in /workspace');
  });

  it('truncates a long description at 80 characters', () => {
    const result = formatTaskTitle('execute_command', '', { description: 'x'.repeat(100) });
    expect(result).toHaveLength(81);
    expect(result.endsWith('…')).toBe(true);
  });

  it('falls back to name and args without a description', () => {
    expect(formatTaskTitle('view', 'src/index.ts', { path: 'src/index.ts' })).toBe('view src/index.ts');
  });

  it('falls back to the bare name when there are no args', () => {
    expect(formatTaskTitle('list_threads', '', {})).toBe('list_threads');
  });

  it('ignores a blank or non-string description', () => {
    expect(formatTaskTitle('view', 'a.ts', { description: '  ', path: 'a.ts' })).toBe('view a.ts');
    expect(formatTaskTitle('view', 'a.ts', { description: '\n\n  \n', path: 'a.ts' })).toBe('view a.ts');
    expect(formatTaskTitle('view', 'a.ts', { description: 42, path: 'a.ts' })).toBe('view a.ts');
  });

  it('keeps only the first line of a multi-line description and collapses whitespace', () => {
    // Issue/PR creators and MCP tools take whole bodies under `description`.
    const body = '\n  Fix the   flaky\tlogin test\n\nIt fails when the clock crosses midnight.\n- step one\n- step two';
    expect(formatTaskTitle('github_create_issue', 'Fix login', { title: 'Fix login', description: body })).toBe(
      'Fix the flaky login test',
    );
  });
});

// ---------------------------------------------------------------------------
// formatResult
// ---------------------------------------------------------------------------

describe('formatResult', () => {
  it.each([
    ['returns the string value directly', 'hello', 'hello'],
    ['returns "(no output)" for null', null, '(no output)'],
    ['returns "(no output)" for undefined', undefined, '(no output)'],
    ['trims leading and trailing whitespace from the output', '  trimmed  ', 'trimmed'],
    ['returns a number serialised as a string', 42, '42'],
  ] as const)('%s', (_title, input, expected) => {
    expect(formatResult(input)).toBe(expected);
  });

  it('serialises non-string values as formatted JSON', () => {
    expect(formatResult({ key: 'value' })).toBe('{\n  "key": "value"\n}');
  });

  it('truncates output longer than 300 characters', () => {
    const long = 'x'.repeat(350);
    const result = formatResult(long);
    expect(result).toHaveLength(301); // 300 + ellipsis
    expect(result.endsWith('…')).toBe(true);
  });

  it('does not truncate output of exactly 300 characters', () => {
    const exact = 'x'.repeat(300);
    expect(formatResult(exact)).toBe(exact);
  });

  it('prepends "Error: " when isError is true', () => {
    expect(formatResult('timeout', true)).toBe('Error: timeout');
  });

  it('prepends "Error: " to "(no output)" when isError is true and value is null', () => {
    expect(formatResult(null, true)).toBe('Error: (no output)');
  });
});

// ---------------------------------------------------------------------------
// formatToolHeader
// ---------------------------------------------------------------------------

describe('formatToolHeader', () => {
  it('formats the header with argsSummary as italic name + code arg', () => {
    expect(formatToolHeader('search', 'cats')).toBe('*search* `cats`');
  });

  it('formats the header without args when argsSummary is empty', () => {
    expect(formatToolHeader('search', '')).toBe('*search*');
  });
});

// ---------------------------------------------------------------------------
// formatToolRunning (plain text path only)
// ---------------------------------------------------------------------------

describe('formatToolRunning (plain text)', () => {
  it('renders the spinner indicator with args', () => {
    const result = formatToolRunning('search', 'cats', false);
    expect(result).toBe('*search* `cats` ⋯');
  });

  it('renders the spinner indicator without args', () => {
    const result = formatToolRunning('search', '', false);
    expect(result).toBe('*search* ⋯');
  });
});

// ---------------------------------------------------------------------------
// formatToolResult (plain text path only)
// ---------------------------------------------------------------------------

describe('formatToolResult (plain text)', () => {
  it('renders a success result with duration', () => {
    const result = formatToolResult('search', 'cats', '5 results', false, 123, false);
    expect(result).toContain('*search* `cats`');
    expect(result).toContain('✓');
    expect(result).toContain('123ms');
    expect(result).toContain('5 results');
  });

  it('renders a success result without duration', () => {
    const result = formatToolResult('search', 'cats', 'ok', false, undefined, false);
    expect(result).toContain('✓');
    expect(result).not.toContain('ms');
  });

  it('renders an error result', () => {
    const result = formatToolResult('search', '', 'timeout', true, 50, false);
    expect(result).toContain('✗');
    expect(result).toContain('Error: timeout');
  });

  it('does not double-prepend "Error:" if result already starts with it', () => {
    const result = formatToolResult('search', '', 'Error: timeout', true, undefined, false);
    expect(result).not.toContain('Error: Error:');
  });

  it('formats duration >= 1000ms as seconds', () => {
    const result = formatToolResult('search', '', 'ok', false, 2500, false);
    expect(result).toContain('2.5s');
  });
});

// ---------------------------------------------------------------------------
// formatToolApproval (plain text path only)
// ---------------------------------------------------------------------------

describe('formatToolApproval (plain text)', () => {
  it('includes the tool header and approval instructions', () => {
    const result = formatToolApproval('run_code', 'print()', 'call-123', false);
    expect(result).toContain('*run_code*');
    expect(result).toContain('`print()`');
    expect(result).toContain('Requires approval');
    expect(result).toContain('approve');
    expect(result).toContain('deny');
  });

  it('works without an args summary', () => {
    const result = formatToolApproval('run_code', '', 'call-123', false);
    expect(result).toContain('*run_code*');
    expect(result).toContain('Requires approval');
  });
});

// ---------------------------------------------------------------------------
// formatToolApproved (plain text path only)
// ---------------------------------------------------------------------------

describe('formatToolApproved (plain text)', () => {
  it('includes the tool header and approved status', () => {
    const result = formatToolApproved('run_code', 'print()', false);
    expect(result).toContain('*run_code*');
    expect(result).toContain('✓ Approved');
  });

  it('works without an args summary', () => {
    const result = formatToolApproved('run_code', '', false);
    expect(result).toContain('*run_code*');
    expect(result).toContain('✓ Approved');
  });

  it('includes the user who approved when provided', () => {
    const result = formatToolApproved('run_code', 'print()', false, 'alice');
    expect(result).toContain('✓ Approved by alice');
  });

  it('omits the "by …" suffix when byUser is undefined', () => {
    const result = formatToolApproved('run_code', '', false);
    expect(result).not.toContain('by');
  });
});

// ---------------------------------------------------------------------------
// formatToolDenied (plain text path only)
// ---------------------------------------------------------------------------

describe('formatToolDenied (plain text)', () => {
  it('includes the tool header and denied status', () => {
    const result = formatToolDenied('run_code', 'print()', undefined, false);
    expect(typeof result).toBe('string');
    expect(result).toContain('*run_code*');
    expect(result).toContain('✗ Denied');
  });

  it('includes the user who denied when provided', () => {
    const result = formatToolDenied('run_code', 'print()', 'alice', false);
    expect(result).toContain('by alice');
  });

  it('omits the "by …" suffix when byUser is undefined', () => {
    const result = formatToolDenied('run_code', '', undefined, false);
    expect(result).not.toContain('by');
  });
});

// ---------------------------------------------------------------------------
// toolResumeButton
// ---------------------------------------------------------------------------

describe('toolResumeButton', () => {
  it('builds a button whose id names the tool call and the action', () => {
    expect(toolResumeButton({ toolCallId: 'call_abc', action: 'connect', label: 'Connect', style: 'primary' })).toEqual(
      {
        type: 'button',
        id: 'resume:call_abc:connect',
        label: 'Connect',
        style: 'primary',
      },
    );
    expect(toolResumeButton({ toolCallId: 'call_abc', action: 'cancel', label: 'Cancel' })).toEqual({
      type: 'button',
      id: 'resume:call_abc:cancel',
      label: 'Cancel',
    });
  });

  it('round-trips through the click parser, even when the tool call id has colons', () => {
    const { id } = toolResumeButton({ toolCallId: 'a:b:c', action: 'done', label: 'Done' });
    expect(parseToolResumeActionId(id)).toEqual({ toolCallId: 'a:b:c', action: 'done' });
  });

  it.each(['', 'Connect', '1go', 'go now', 'go:on', 'a'.repeat(17)])('rejects the action name %j', action => {
    expect(() => toolResumeButton({ toolCallId: 'call_abc', action, label: 'Go' })).toThrow(/must match/);
  });

  it('rejects an empty tool call id', () => {
    expect(() => toolResumeButton({ toolCallId: '', action: 'go', label: 'Go' })).toThrow(/toolCallId is required/);
  });

  // Telegram's adapter sends a button id as `chat:{"a":"<id>"}` (13 bytes around it),
  // and Telegram accepts 64 bytes, so the posted id, pause tag included, gets 51.
  it("accepts the longest id Telegram's 64 bytes of button data fit once posted", () => {
    const action = 'a'.repeat(16);
    const toolCallId = 'x'.repeat(22);
    // `resume:` (7) + id (22) + `:` (1) + action (16) = 46, plus `.<pause>` (5) when posted
    const button = toolResumeButton({ toolCallId, action, label: 'Go' });
    expect(button.id).toHaveLength(46);
    const posted = tagToolResumeButtons(
      { type: 'card', children: [{ type: 'actions', children: [button] }] },
      toolCallId,
      'beef',
    );
    const id = JSON.stringify(posted).match(/"(resume:[^"]+)"/)![1]!;
    expect(new TextEncoder().encode(`chat:${JSON.stringify({ a: id })}`)).toHaveLength(64);
  });

  it("fits a provider's tool call id with a short action", () => {
    // An Anthropic tool call id is 30 characters.
    expect(() =>
      toolResumeButton({ toolCallId: 'toolu_01A09q90qw90lq917835lq9a', action: 'connect', label: 'Connect' }),
    ).not.toThrow();
  });

  it('rejects ids too long for Telegram, counting bytes rather than characters', () => {
    expect(() => toolResumeButton({ toolCallId: 'x'.repeat(23), action: 'a'.repeat(16), label: 'Go' })).toThrow(
      /takes 65 bytes/,
    );
    // 22 characters, 23 bytes.
    expect(() => toolResumeButton({ toolCallId: `${'x'.repeat(21)}é`, action: 'a'.repeat(16), label: 'Go' })).toThrow(
      /takes 65 bytes/,
    );
  });
});

describe('parseToolResumeActionId', () => {
  it.each([
    'tool_approve:call_abc',
    'resume:call_abc',
    'resume::go',
    'resume:call_abc:Go',
    'resume:call_abc:go.',
    'resume:call_abc:go.BEEF',
    'resume:call_abc:go.beef.beef',
  ])('ignores %j', actionId => {
    expect(parseToolResumeActionId(actionId)).toBeUndefined();
  });

  it('reads the pause a posted button carries', () => {
    expect(parseToolResumeActionId('resume:a:b:go.beef')).toEqual({ toolCallId: 'a:b', action: 'go', pause: 'beef' });
  });
});

describe('pause tags', () => {
  const step = (title: string, actions: string[]): CardElement => ({
    type: 'card',
    title,
    children: [
      {
        type: 'actions',
        children: actions.map(action => toolResumeButton({ toolCallId: 'call_1', action, label: action })),
      },
    ],
  });

  it("tags only the call's own buttons, and reads the same before and after tagging", () => {
    const card: CardElement = {
      ...step('Pick', ['next', 'stop']),
      children: [
        ...step('Pick', ['next', 'stop']).children,
        { type: 'actions', children: [{ type: 'button', id: 'resume:call_2:next', label: 'other' }] },
      ],
    };
    const pause = pauseTagOf(card, 'call_1');
    const posted = tagToolResumeButtons(card, 'call_1', pause);
    expect(JSON.stringify(posted)).toContain(`"resume:call_1:next.${pause}"`);
    expect(JSON.stringify(posted)).toContain('"resume:call_2:next"');
    expect(pauseTagOf(posted, 'call_1')).toBe(pause);
    expect(untagToolResumeButtons(posted, 'call_1')).toEqual(card);
  });

  it('gives a card read back from storage, keys reordered, the same tag', () => {
    const card = step('Pick', ['next', 'stop']);
    const reverseKeys = (node: unknown): unknown =>
      Array.isArray(node)
        ? node.map(reverseKeys)
        : node && typeof node === 'object'
          ? Object.fromEntries(
              Object.entries(node)
                .reverse()
                .map(([key, value]) => [key, reverseKeys(value)]),
            )
          : node;
    const reordered = reverseKeys(card) as CardElement;
    expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(card));
    expect(pauseTagOf(reordered, 'call_1')).toBe(pauseTagOf(card, 'call_1'));
  });

  it('only lets a click answer the step it was posted for', () => {
    const first = step('Step 1', ['next', 'stop']);
    const second = step('Step 2', ['done', 'stop']);
    const firstPause = pauseTagOf(first, 'call_1');
    const secondPause = pauseTagOf(second, 'call_1');
    expect(firstPause).not.toBe(secondPause);
    const shown = tagToolResumeButtons(second, 'call_1', secondPause);
    for (const current of [second, shown]) {
      expect(offersToolResume(current, { toolCallId: 'call_1', action: 'stop', pause: secondPause })).toBe(true);
      // `stop` from step 1 is offered again, but it was posted for the earlier pause.
      expect(offersToolResume(current, { toolCallId: 'call_1', action: 'stop', pause: firstPause })).toBe(false);
      expect(offersToolResume(current, { toolCallId: 'call_1', action: 'next', pause: secondPause })).toBe(false);
      expect(offersToolResume(current, { toolCallId: 'call_1', action: 'stop', pause: undefined })).toBe(false);
    }
  });
});
