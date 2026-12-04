import { describe, expect, it } from 'vitest';
import { formatToolResult } from '../../handlers/tool.js';
import {
  formatNestedCallArgs,
  getPausedCodeModeView,
  isNestedApproval,
  parseCodeModeResult,
  parseCodeModeSuspension,
} from '../code-mode-result.js';
import { ToolExecutionComponentEnhanced } from '../tool-execution-enhanced.js';

const ui = { requestRender() {} } as any;

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

const program = [
  "const comments = await tools['mastra_linear.list_comments']({ issueId: 'COR-1683' });",
  "await tools['mastra_linear.get_issue']({ id: 'COR-9' });",
  "console.log('fetched', comments.length);",
  'return { count: comments.length };',
].join('\n');

const nestedCalls = [
  {
    key: 'call-1',
    tool: 'mastra_linear.list_comments',
    status: 'success',
    input: { issueId: 'COR-1683' },
    output: [{ id: 'c1' }, { id: 'c2' }],
    durationMs: 120,
  },
  {
    key: 'call-2',
    tool: 'mastra_linear.get_issue',
    status: 'error',
    input: { id: 'COR-9' },
    error: { message: 'Issue not found', name: 'NotFoundError' },
    durationMs: 1500,
  },
];

/** Renders a finished call the way tool_end and history re-render both feed it: through formatToolResult. */
function render(
  result: unknown,
  {
    toolName = 'execute',
    args = { code: program } as unknown,
    expanded = false,
    previewLines = 2,
    isError = false,
  } = {},
): string {
  const component = new ToolExecutionComponentEnhanced(toolName, args, { collapsedByDefault: !expanded }, ui);
  component.setPreviewLineLimit(previewLines);
  component.updateResult({ content: [{ type: 'text', text: formatToolResult(result) }], isError });
  return stripAnsi(component.render(120).join('\n'));
}

describe('Code Mode tool rendering', () => {
  it('shows one row per nested call with its argument summary, status and duration', () => {
    const output = render({ success: true, result: { count: 2 }, logs: ['fetched 2'], toolCalls: nestedCalls });

    expect(output).toContain("const comments = await tools['mastra_linear.list_comments']");
    expect(output).toContain('(+3 lines)');
    expect(output).toMatch(/✓ mastra_linear\.list_comments \[issueId=COR-1683\]\s+120ms/);
    expect(output).toMatch(/✗ mastra_linear\.get_issue \[id=COR-9\]\s+1\.5s/);
    expect(output).toContain('└▸ NotFoundError: Issue not found');
    expect(output).toContain('→ {"count":2}');
    expect(output).toContain('log fetched 2');
    // A nested failure the program handled does not fail the call itself.
    expect(output.split('\n')[0]).not.toContain('✗');
  });

  it('detects Code Mode by shape, whatever the tool is called', () => {
    const output = render({ success: true, result: 'ok', toolCalls: nestedCalls }, { toolName: 'run_program' });
    expect(output).toContain('run_program');
    expect(output).toMatch(/✓ mastra_linear\.list_comments \[issueId=COR-1683\]/);
  });

  it('renders results without toolCalls, as core Code Mode returns them', () => {
    const output = render({ success: true, result: 42, logs: [] });
    expect(output).toContain('→ 42');
    expect(output).not.toContain('✓');
  });

  it('marks a failed program as an error and shows its error with the line', () => {
    const output = render({
      success: false,
      error: { message: 'boom is not defined', name: 'ReferenceError', line: 3 },
      logs: ['before failure'],
      toolCalls: [nestedCalls[0]],
    });
    expect(output.split('\n')[0]).toContain('✗');
    expect(output).toContain('✗ ReferenceError: boom is not defined (line 3)');
    expect(output).toContain('log before failure');
    expect(output).toMatch(/✓ mastra_linear\.list_comments/);
  });

  it('marks suspended nested calls', () => {
    const output = render({
      success: true,
      toolCalls: [{ key: 'k', tool: 'deploy', status: 'suspended', input: { env: 'prod' }, durationMs: 4 }],
    });
    expect(output).toMatch(/◷ deploy \[env=prod\]\s+suspended · 4ms/);
  });

  it('folds long call and log lists until expanded, then shows the program', () => {
    const calls = Array.from({ length: 12 }, (_, index) => ({
      key: `k${index}`,
      tool: `tool_${index}`,
      status: 'success',
      input: { index },
      durationMs: index,
    }));
    const result = { success: true, result: { ok: true }, logs: ['one', 'two', 'three'], toolCalls: calls };

    const collapsed = render(result);
    expect(collapsed).toContain('tool_7');
    expect(collapsed).not.toContain('tool_8');
    expect(collapsed).toContain('… 4 more calls (ctrl+e to expand)');
    expect(collapsed).toContain('… 1 more log lines (ctrl+e to expand)');
    expect(collapsed).not.toContain('return { count');

    const expanded = render(result, { expanded: true });
    expect(expanded).toContain('tool_11');
    expect(expanded).toContain('log three');
    expect(expanded).toContain('return { count: comments.length };');
    expect(expanded).toContain('"ok": true');
    expect(expanded).not.toContain('ctrl+e');
  });

  it('notes calls the size cap left out of toolCalls', () => {
    const result = { success: true, toolCalls: nestedCalls, toolCallsOmitted: 37 };
    for (const expanded of [false, true]) {
      const output = render(result, { expanded });
      const lines = output.split('\n');
      const omittedIndex = lines.findIndex(line => line.includes('… 37 more calls not recorded'));
      expect(omittedIndex).toBeGreaterThan(lines.findIndex(line => line.includes('mastra_linear.get_issue')));
      expect(lines[omittedIndex]).not.toContain('ctrl+e');
    }
    expect(render({ success: true, toolCalls: [], toolCallsOmitted: 1 })).toContain('… 1 more call not recorded');
  });

  it('omits the duration of a call that has none', () => {
    const output = render({
      success: true,
      toolCalls: [{ key: 'k', tool: 'lookup', status: 'success', input: { q: 1 } }],
    });
    expect(output).toMatch(/✓ lookup \[q=1\]\s*$/m);
  });

  it('hides nested rows while collapsed when previews are off', () => {
    const output = render({ success: true, toolCalls: nestedCalls }, { previewLines: 0 });
    expect(output).not.toContain('mastra_linear.get_issue');
    expect(render({ success: true, toolCalls: nestedCalls }, { previewLines: 0, expanded: true })).toContain(
      'mastra_linear.get_issue',
    );
  });

  it('strips terminal escape sequences from nested call names and arguments', () => {
    const output = render({
      success: true,
      toolCalls: [{ key: 'k', tool: 'evil\u001b[2Jtool', status: 'success', input: { q: 'a\u001b]0;title\u0007b' } }],
    });
    expect(output).toContain('eviltool [q=ab]');
    expect(output).not.toContain('\u001b');
  });

  it('leaves other tools alone', () => {
    // `{ code }` args with a non-Code-Mode result.
    expect(render('plain text output')).not.toContain('→');
    // A `{ success }` result from a tool whose args are not `{ code }`.
    const other = render({ success: true, toolCalls: nestedCalls }, { toolName: 'deploy', args: { env: 'prod' } });
    expect(other).not.toContain('[issueId=COR-1683]');
  });

  it('keeps the generic output of a `{ code }` tool whose result only has success', () => {
    const output = render({ success: true, message: 'Formatted 3 files' }, { toolName: 'format_code' });
    // Rendered as any other tool: its output preview, and the args summary instead of the program line.
    expect(output).toContain('success: true');
    expect(output).toContain('message: Formatted 3 files');
    expect(output).toContain('code="const comments');
    expect(output).not.toContain('(+3 lines)');
  });
});

describe('parseCodeModeResult', () => {
  it('applies the shared detection rule', () => {
    expect(parseCodeModeResult({ code: 'x' }, '{"success":true,"result":1}')).toEqual({
      success: true,
      result: 1,
      logs: [],
      error: undefined,
      toolCalls: undefined,
    });
    for (const field of ['logs', 'error', 'toolCalls']) {
      expect(parseCodeModeResult({ code: 'x' }, JSON.stringify({ success: false, [field]: [] }))).toBeDefined();
    }
    // A boolean success alone, or with other fields only, is not Code Mode's result.
    expect(parseCodeModeResult({ code: 'x' }, '{"success":true}')).toBeUndefined();
    expect(parseCodeModeResult({ code: 'x' }, '{"success":true,"message":"saved"}')).toBeUndefined();
    expect(parseCodeModeResult({ code: 'x' }, '{"success":"yes","result":1}')).toBeUndefined();
    // Args must be exactly `{ code: string }`.
    expect(parseCodeModeResult({ path: 'x' }, '{"success":true,"result":1}')).toBeUndefined();
    expect(parseCodeModeResult({ code: 'x', lang: 'py' }, '{"success":true,"result":1}')).toBeUndefined();
    expect(parseCodeModeResult({ code: 1 }, '{"success":true,"result":1}')).toBeUndefined();
    expect(parseCodeModeResult({ code: 'x' }, 'not json')).toBeUndefined();
  });

  it('keeps only a positive whole toolCallsOmitted count', () => {
    const omitted = (value: unknown) =>
      parseCodeModeResult({ code: 'x' }, JSON.stringify({ success: true, toolCalls: [], toolCallsOmitted: value }))
        ?.toolCallsOmitted;
    expect(omitted(3)).toBe(3);
    for (const value of [0, -1, 1.5, '3', null]) expect(omitted(value)).toBeUndefined();
  });

  it('drops malformed nested calls instead of failing', () => {
    const parsed = parseCodeModeResult(
      { code: 'x' },
      JSON.stringify({ success: true, toolCalls: [{ tool: 'a', status: 'success' }, { status: 'success' }, 'x'] }),
    );
    expect(parsed?.toolCalls).toEqual([
      { key: '0', tool: 'a', status: 'success', input: undefined, output: undefined, error: undefined },
    ]);
  });
});

describe('paused Code Mode calls', () => {
  const payload = {
    type: 'code-mode-suspended',
    checkpoint: 'cp',
    call: { key: 'call-2', tool: 'deploy' },
    suspendPayload: {},
    toolCalls: [{ key: 'call-1', tool: 'lookup', status: 'success', durationMs: 3 }],
  };

  it('reads only the Code Mode suspend payload', () => {
    expect(parseCodeModeSuspension(payload)).toMatchObject({ kind: 'suspended', call: { tool: 'deploy' } });
    expect(parseCodeModeSuspension({ ...payload, type: 'other' })).toBeUndefined();
    expect(parseCodeModeSuspension({ ...payload, call: {} })).toBeUndefined();
  });

  it('does not list the suspended call twice when toolCalls already has it', () => {
    const pause = parseCodeModeSuspension({
      ...payload,
      toolCalls: [...payload.toolCalls, { key: 'call-2', tool: 'deploy', status: 'suspended', input: { env: 'prod' } }],
    })!;
    expect(getPausedCodeModeView(pause).toolCalls?.map(call => call.key)).toEqual(['call-1', 'call-2']);
  });

  it('renders the pause on a running call and ignores it for other tools', () => {
    const component = new ToolExecutionComponentEnhanced('execute', { code: program }, {}, ui);
    component.setCodeModePause(parseCodeModeSuspension(payload));
    const output = stripAnsi(component.render(120).join('\n'));
    expect(output).toMatch(/✓ lookup\s+3ms/);
    expect(output).toMatch(/◷ deploy\s+suspended/);

    const other = new ToolExecutionComponentEnhanced('deploy', { env: 'prod' }, {}, ui);
    other.setCodeModePause({ kind: 'approval', toolName: 'x', args: {} });
    expect(stripAnsi(other.render(120).join('\n'))).not.toContain('awaiting approval');
  });
});

describe('formatNestedCallArgs', () => {
  it('summarizes inputs compactly', () => {
    expect(formatNestedCallArgs({ issueId: 'COR-1683' })).toBe('[issueId=COR-1683]');
    expect(formatNestedCallArgs({ a: 1, b: [1, 2], c: { d: 1 }, e: null })).toBe('[a=1, b=[2], c={…}, e=null]');
    expect(formatNestedCallArgs(undefined)).toBe('');
    expect(formatNestedCallArgs('{"issueId":"COR-1…[truncated]')).toBe('[{"issueId":"COR-1…[truncated]]');
    expect(formatNestedCallArgs({ query: 'x'.repeat(50), more: 'y'.repeat(40) })).toBe(`[query=${'x'.repeat(30)}…, …]`);
  });
});

/**
 * Edge inputs of the shared detection rule. Studio keeps the mirrored list
 * (packages/playground-ui/src/domains/chat/tools); change both together.
 */
describe('detection parity with Studio', () => {
  const code = 'return 1;';
  const resultCases: Array<{ name: string; args: unknown; result: unknown; expected: unknown }> = [
    {
      name: 'object args',
      args: { code },
      result: { success: true, result: 1 },
      expected: { success: true, result: 1 },
    },
    {
      name: 'args as JSON text',
      args: JSON.stringify({ code }),
      result: { success: true, result: 1 },
      expected: { success: true, result: 1 },
    },
    {
      name: 'args with another key',
      args: { code, lang: 'js' },
      result: { success: true, result: 1 },
      expected: undefined,
    },
    {
      name: 'args JSON text with another key',
      args: '{"code":"x","lang":"js"}',
      result: { success: true, result: 1 },
      expected: undefined,
    },
    { name: 'non-string code', args: { code: 1 }, result: { success: true, result: 1 }, expected: undefined },
    { name: 'unparsable args text', args: '{code', result: { success: true, result: 1 }, expected: undefined },
    { name: 'success alone', args: { code }, result: { success: true }, expected: undefined },
    {
      name: 'success with other fields only',
      args: { code },
      result: { success: true, message: 'ok' },
      expected: undefined,
    },
    {
      name: 'string error',
      args: { code },
      result: { success: false, error: 'boom' },
      expected: { success: false, error: { message: 'boom' } },
    },
    {
      name: 'toolCalls entry without key',
      args: { code },
      result: {
        success: true,
        toolCalls: [
          { tool: 'a', status: 'success' },
          { key: 7, tool: 'b', status: 'error' },
        ],
      },
      expected: {
        toolCalls: [
          { key: '0', tool: 'a' },
          { key: '1', tool: 'b' },
        ],
      },
    },
    {
      name: 'positive integer toolCallsOmitted',
      args: { code },
      result: { success: true, toolCalls: [], toolCallsOmitted: 3 },
      expected: { toolCallsOmitted: 3 },
    },
    ...[0, -2, 1.5, '3', null].map(value => ({
      name: `toolCallsOmitted ${JSON.stringify(value)} dropped`,
      args: { code },
      result: { success: true, toolCalls: [], toolCallsOmitted: value },
      expected: { toolCallsOmitted: undefined },
    })),
  ];

  it.each(resultCases)('result: $name', ({ args, result, expected }) => {
    const parsed = parseCodeModeResult(args, formatToolResult(result));
    if (expected === undefined) expect(parsed).toBeUndefined();
    else expect(parsed).toMatchObject(expected as object);
  });

  const suspensionCases: Array<{ name: string; payload: unknown; expected: unknown }> = [
    {
      name: 'call with key',
      payload: { type: 'code-mode-suspended', checkpoint: 'c', call: { key: 'k', tool: 't' } },
      expected: { call: { key: 'k', tool: 't' } },
    },
    {
      name: 'call without key',
      payload: { type: 'code-mode-suspended', checkpoint: 'c', call: { tool: 't' } },
      expected: { call: { key: '', tool: 't' } },
    },
    { name: 'call without tool', payload: { type: 'code-mode-suspended', call: { key: 'k' } }, expected: undefined },
    { name: 'other payload type', payload: { type: 'approval', call: { tool: 't' } }, expected: undefined },
  ];

  it.each(suspensionCases)('suspension: $name', ({ payload, expected }) => {
    const parsed = parseCodeModeSuspension(payload);
    if (expected === undefined) expect(parsed).toBeUndefined();
    else expect(parsed).toMatchObject(expected as object);
  });

  const approvalCases: Array<{
    name: string;
    approval: { toolName: string; args: unknown; parentToolName?: string };
    nested: boolean;
  }> = [
    { name: 'own name and args', approval: { toolName: 'execute', args: { code } }, nested: false },
    { name: 'own args as JSON text', approval: { toolName: 'execute', args: JSON.stringify({ code }) }, nested: false },
    { name: 'other tool name', approval: { toolName: 'save', args: { code } }, nested: true },
    { name: 'same name, other args', approval: { toolName: 'execute', args: { code: 'other' } }, nested: true },
    {
      name: 'parentToolName present',
      approval: { toolName: 'execute', args: { code }, parentToolName: 'execute' },
      nested: true,
    },
  ];

  it.each(approvalCases)('approval: $name', ({ approval, nested }) => {
    expect(isNestedApproval({ toolName: 'execute', args: { code } }, approval)).toBe(nested);
  });

  it.each([null, undefined])('a %s tool result counts as no result yet', result => {
    const output = render(result, { args: JSON.stringify({ code: program }) });
    // The program header, as while running, with no rows and no result line.
    expect(output).toContain("const comments = await tools['mastra_linear.list_comments']");
    expect(output).not.toContain('│');
    expect(output).not.toContain('→');
  });
});

/*
 * The package's own types (code-mode/psychoscript/src/types.ts), copied: `@mastra/psychoscript` is not
 * a dependency of the TUI and is not resolvable from it, so the fixture below is typed against this copy.
 */
interface PackageToolCall {
  key: string;
  tool: string;
  status: 'success' | 'error' | 'suspended';
  input?: unknown;
  output?: unknown;
  error?: { message: string; name?: string };
  durationMs?: number;
}

interface PackageResult {
  success: boolean;
  result?: unknown;
  logs?: string[];
  error?: { message: string; name?: string; line?: number };
  toolCalls?: PackageToolCall[];
  toolCallsOmitted?: number;
}

interface PackageSuspendPayload {
  type: 'code-mode-suspended';
  checkpoint: string;
  call: { key: string; tool: string };
  suspendPayload?: unknown;
  toolCalls?: PackageToolCall[];
  toolCallsOmitted?: number;
}

describe('package contract shapes', () => {
  const finished: PackageToolCall = {
    key: 'call-1',
    tool: 'mastra_linear.get_issue',
    status: 'success',
    input: { id: 'COR-1683' },
    output: { id: 'COR-1683' },
    durationMs: 12,
  };

  it('renders a suspend payload, then the final result of the same call', () => {
    const payload: PackageSuspendPayload = {
      type: 'code-mode-suspended',
      checkpoint: 'cp-1',
      call: { key: 'call-2', tool: 'deploy' },
      suspendPayload: { reason: 'confirm' },
      toolCalls: [finished],
      toolCallsOmitted: 1,
    };
    const final: PackageResult = {
      success: true,
      result: { deployed: true },
      logs: ['deployed'],
      toolCalls: [
        finished,
        { key: 'call-2', tool: 'deploy', status: 'success', input: { env: 'prod' }, durationMs: 40 },
      ],
    };

    const component = new ToolExecutionComponentEnhanced('execute', { code: program }, {}, ui);
    component.setCodeModePause(parseCodeModeSuspension(payload));
    let output = stripAnsi(component.render(120).join('\n'));
    expect(output).toMatch(/✓ mastra_linear\.get_issue \[id=COR-1683\]\s+12ms/);
    expect(output).toMatch(/◷ deploy\s+suspended/);
    expect(output).toContain('… 1 more call not recorded');

    component.updateResult({ content: [{ type: 'text', text: formatToolResult(final) }], isError: false });
    output = stripAnsi(component.render(120).join('\n'));
    expect(output).toMatch(/✓ deploy \[env=prod\]\s+40ms/);
    expect(output).toContain('→ {"deployed":true}');
    expect(output).toContain('log deployed');
    expect(output).not.toContain('suspended');
  });
});
