import type {
  CodeModeProgressEvent as PsychoscriptProgressEvent,
  CodeModeSuspendPayload as PsychoscriptSuspendPayload,
  PsychoscriptCodeModeResult,
} from '@mastra/psychoscript';
import { describe, expect, it } from 'vitest';
import {
  codeModeCallRows,
  getCodeModeCall,
  getCodeModeSuspension,
  nestedApproval,
  reduceCodeModeProgress,
  summarizeCodeModeInput,
} from '../code-mode';
import type { CodeModeProgressEvent, CodeModeResult, CodeModeSuspension } from '../code-mode';

describe('getCodeModeCall', () => {
  describe('when args are an object with a string code field', () => {
    it('returns the code alone when the program has not run yet', () => {
      expect(getCodeModeCall({ code: 'return 1;' }, undefined)).toEqual({ code: 'return 1;' });
      expect(getCodeModeCall({ code: 'return 1;' }, null)).toEqual({ code: 'return 1;' });
    });

    it('returns the code and a successful result carrying result and logs', () => {
      const result = { success: true, result: 2, logs: ['done'] };

      expect(getCodeModeCall({ code: 'return 1 + 1;' }, result)).toEqual({ code: 'return 1 + 1;', result });
    });

    it('returns the code and a failed result carrying an error', () => {
      const result = { success: false, error: { message: 'boom', name: 'Error', line: 3 } };

      expect(getCodeModeCall({ code: 'throw new Error("boom");' }, result)).toEqual({
        code: 'throw new Error("boom");',
        result,
      });
    });

    it('accepts a result that only has the logs key', () => {
      const result = { success: true, logs: [] };

      expect(getCodeModeCall({ code: 'console.log(1);' }, result)).toEqual({ code: 'console.log(1);', result });
    });

    it('accepts a result that only has the result key', () => {
      const result = { success: true, result: null };

      expect(getCodeModeCall({ code: 'return null;' }, result)).toEqual({ code: 'return null;', result });
    });
  });

  it('returns null for args that are not an object', () => {
    expect(getCodeModeCall(JSON.stringify({ code: 'return 3;' }), { success: true, result: 3 })).toBeNull();
    expect(getCodeModeCall(null, undefined)).toBeNull();
  });

  describe('when args have no string code field', () => {
    it('returns null when code is absent', () => {
      expect(getCodeModeCall({ command: 'ls' }, { success: true, result: 'x' })).toBeNull();
    });

    it('returns null when code is not a string', () => {
      expect(getCodeModeCall({ code: 42 }, undefined)).toBeNull();
      expect(getCodeModeCall({ code: null }, undefined)).toBeNull();
    });
  });

  describe('when the result does not match the Code Mode shape', () => {
    it('returns null for an unrelated object result', () => {
      expect(getCodeModeCall({ code: 'x' }, { rows: [1, 2, 3] })).toBeNull();
    });

    it('returns null for a primitive result', () => {
      expect(getCodeModeCall({ code: 'x' }, 'plain string result')).toBeNull();
      expect(getCodeModeCall({ code: 'x' }, 42)).toBeNull();
      expect(getCodeModeCall({ code: 'x' }, true)).toBeNull();
    });

    it('returns null when success is not a boolean', () => {
      expect(getCodeModeCall({ code: 'x' }, { success: 'yes', result: 1 })).toBeNull();
    });

    it('returns null when success is a boolean without result, logs, error or toolCalls', () => {
      expect(getCodeModeCall({ code: 'x' }, { success: true })).toBeNull();
      expect(getCodeModeCall({ code: 'x' }, { success: false, message: 'x' })).toBeNull();
    });

    it('returns null for a code tool that reports its own success message', () => {
      expect(getCodeModeCall({ code: 'print(1)' }, { success: true, message: 'Ran the snippet' })).toBeNull();
    });

    it('returns null for an array result', () => {
      expect(getCodeModeCall({ code: 'x' }, [{ success: true, result: 1 }])).toBeNull();
    });
  });

  it('accepts a result that only has the toolCalls key', () => {
    const result = { success: true, toolCalls: [] };

    expect(getCodeModeCall({ code: 'x' }, result)).toEqual({ code: 'x', result });
  });

  describe('when the args hold more than a string code', () => {
    it.each([
      ['a code tool with a language', { code: 'print(1)', lang: 'python' }],
      ['a code tool with a file name', { code: 'x', filename: 'a.ts' }],
      ['an array', ['x']],
    ])('returns null for %s, even with a Code Mode result', (_, args) => {
      expect(getCodeModeCall(args, { success: true, result: 1 })).toBeNull();
      expect(getCodeModeCall(args, undefined)).toBeNull();
      expect(getCodeModeCall(args, [started('a', 't')])).toBeNull();
    });
  });

  describe('while the program runs and its result holds progress events', () => {
    it('returns the code and the progress events', () => {
      const progress = [started('a', 'linear.get_issue', { id: 'COR-1' }), ended('a', 'linear.get_issue', 'success')];

      expect(getCodeModeCall({ code: 'x' }, progress)).toEqual({ code: 'x', progress });
    });

    it('accepts an array that also holds other chunks, and the rows skip them', () => {
      const output = [{ unrelated: true }, started('a', 'linear.get_issue'), 'text'];
      const call = getCodeModeCall({ code: 'x' }, output);

      expect(call).toEqual({ code: 'x', progress: output });
      expect(reduceCodeModeProgress(call?.progress ?? []).calls).toMatchObject([{ key: 'a', status: 'running' }]);
    });

    it('returns null for an array with no progress events', () => {
      expect(getCodeModeCall({ code: 'x' }, [])).toBeNull();
      expect(getCodeModeCall({ code: 'x' }, [{ type: 'mcp-task', status: 'working' }])).toBeNull();
      expect(
        getCodeModeCall({ code: 'x' }, [
          { type: 'data-code-mode-call', data: { key: 'a', tool: 't', status: 'done' } },
        ]),
      ).toBeNull();
      // The event fields belong in `data`.
      expect(
        getCodeModeCall({ code: 'x' }, [{ type: 'data-code-mode-call', key: 'a', tool: 't', status: 'running' }]),
      ).toBeNull();
      // The removed log event is not a progress event.
      expect(getCodeModeCall({ code: 'x' }, [{ type: 'data-code-mode-log', data: { message: 'hi' } }])).toBeNull();
    });
  });
});

const started = (key: string, tool: string, input?: unknown, startedAt = 1_000): CodeModeProgressEvent => ({
  type: 'data-code-mode-call',
  data: { key, tool, status: 'running', input, startedAt },
  transient: true,
});

const ended = (
  key: string,
  tool: string,
  status: 'success' | 'error' | 'suspended',
  extra: { output?: unknown; error?: { message: string; name?: string }; durationMs?: number } = {},
): CodeModeProgressEvent => ({
  type: 'data-code-mode-call',
  data: { key, tool, status, durationMs: 5, ...extra },
  transient: true,
});

describe('reduceCodeModeProgress', () => {
  it('keeps one row per key, in start order, updated by its later event', () => {
    const { calls } = reduceCodeModeProgress([
      started('1', 'linear.list_comments', { issueId: 'COR-1683' }, 100),
      started('2', 'notion.search', { query: 'x' }, 110),
      ended('2', 'notion.search', 'error', { error: { message: 'nope', name: 'Error' }, durationMs: 7 }),
      ended('1', 'linear.list_comments', 'success', { output: [1, 2], durationMs: 30 }),
    ]);

    expect(calls).toEqual([
      {
        key: '1',
        tool: 'linear.list_comments',
        status: 'success',
        input: { issueId: 'COR-1683' },
        startedAt: 100,
        output: [1, 2],
        error: undefined,
        durationMs: 30,
      },
      {
        key: '2',
        tool: 'notion.search',
        status: 'error',
        input: { query: 'x' },
        startedAt: 110,
        output: undefined,
        error: { message: 'nope', name: 'Error' },
        durationMs: 7,
      },
    ]);
  });

  it('shows a call that has only started as running', () => {
    const { calls } = reduceCodeModeProgress([started('1', 'linear.get_issue', { id: 'COR-1' }, 100)]);

    expect(calls).toMatchObject([{ key: '1', status: 'running', input: { id: 'COR-1' }, startedAt: 100 }]);
  });

  it('adds a row for an end event whose start it never saw', () => {
    const { calls } = reduceCodeModeProgress([ended('1', 'linear.get_issue', 'suspended')]);

    expect(calls).toMatchObject([{ key: '1', tool: 'linear.get_issue', status: 'suspended', durationMs: 5 }]);
  });

  it('does not reopen a finished call on a late start, but lets a suspended one run again', () => {
    const finished = reduceCodeModeProgress([ended('1', 't', 'success'), started('1', 't')]);
    expect(finished.calls[0]?.status).toBe('success');

    const resumed = reduceCodeModeProgress([
      started('1', 't', { a: 1 }),
      ended('1', 't', 'suspended'),
      started('1', 't'),
    ]);
    expect(resumed.calls[0]).toMatchObject({ status: 'running', input: { a: 1 }, durationMs: undefined });
  });
});

describe('codeModeCallRows', () => {
  it('reads rows and logs from the final result once the program finished', () => {
    const result: CodeModeResult = {
      success: true,
      result: 2,
      logs: ['done'],
      toolCalls: [
        { key: '1', tool: 'linear.get_issue', status: 'success', input: { id: 'COR-1' }, output: 'ok', durationMs: 12 },
      ],
    };

    expect(codeModeCallRows({ result, progress: [started('stale', 't')] })).toEqual({
      calls: [
        {
          key: '1',
          tool: 'linear.get_issue',
          status: 'success',
          input: { id: 'COR-1' },
          output: 'ok',
          error: undefined,
          durationMs: 12,
        },
      ],
      logs: ['done'],
    });
  });

  it('keeps a call without a duration and reports the calls the size cap left out', () => {
    const result: CodeModeResult = {
      success: true,
      toolCalls: [{ key: '1', tool: 'linear.get_issue', status: 'suspended' }],
      toolCallsOmitted: 3,
    };

    const rows = codeModeCallRows({ result });

    expect(rows.calls).toMatchObject([{ key: '1', status: 'suspended', durationMs: undefined }]);
    expect(rows.omitted).toBe(3);
  });

  it('reports no left-out calls for a zero or invalid count', () => {
    expect(codeModeCallRows({ result: { success: true, toolCalls: [], toolCallsOmitted: 0 } }).omitted).toBeUndefined();
    expect(codeModeCallRows({ result: { success: true, toolCalls: [] } }).omitted).toBeUndefined();
  });

  it('skips toolCalls entries that do not match the contract', () => {
    const rows = codeModeCallRows({
      result: {
        success: true,
        toolCalls: [
          { tool: 'a', status: 'success' },
          { key: 'k', tool: 'b', status: 'success' },
        ] as CodeModeResult['toolCalls'],
      },
    });

    expect(rows.calls.map(row => row.key)).toEqual(['k']);
  });

  it('has no rows for a core Code Mode result without toolCalls', () => {
    expect(codeModeCallRows({ result: { success: true, result: 1 } })).toEqual({ calls: [], logs: [] });
  });

  it('reads rows from the progress events while the program runs, with no logs until the result', () => {
    const rows = codeModeCallRows({ progress: [started('1', 't', undefined, 5)] });

    expect(rows.calls).toMatchObject([{ key: '1', status: 'running', startedAt: 5 }]);
    expect(rows.logs).toEqual([]);
  });
});

const suspension = (over: Partial<CodeModeSuspension> = {}): CodeModeSuspension => ({
  type: 'code-mode-suspended',
  checkpoint: 'ckpt-1',
  call: { key: 'k2', tool: 'linear.save_issue' },
  suspendPayload: { reason: 'needs input' },
  toolCalls: [{ key: 'k1', tool: 'linear.get_issue', status: 'success', input: { id: 'COR-1' }, durationMs: 4 }],
  ...over,
});

describe('getCodeModeSuspension', () => {
  it('reads a Code Mode suspend payload', () => {
    expect(getCodeModeSuspension(suspension())).toEqual(suspension());
  });

  it('ignores other suspend payloads', () => {
    expect(getCodeModeSuspension(undefined)).toBeUndefined();
    expect(getCodeModeSuspension({ type: 'approval' })).toBeUndefined();
    expect(getCodeModeSuspension({ type: 'code-mode-suspended', call: { key: 'k', tool: 1 } })).toBeUndefined();
    expect(getCodeModeSuspension({ type: 'code-mode-suspended', call: { tool: 't' } })).toBeUndefined();
  });
});

describe('codeModeCallRows while the program is suspended', () => {
  it('draws the calls before it and the call that suspended, after a reload with no progress', () => {
    const rows = codeModeCallRows({ suspendPayload: suspension({ toolCallsOmitted: 2 }) });

    expect(rows.calls).toMatchObject([
      { key: 'k1', tool: 'linear.get_issue', status: 'success', durationMs: 4 },
      { key: 'k2', tool: 'linear.save_issue', status: 'suspended' },
    ]);
    expect(rows.omitted).toBe(2);
  });

  it('keeps the suspended call input from the progress events', () => {
    const rows = codeModeCallRows({
      progress: [
        started('k1', 'linear.get_issue', { id: 'COR-1' }),
        ended('k1', 'linear.get_issue', 'success'),
        started('k2', 'linear.save_issue', { title: 'x' }),
      ],
      suspendPayload: suspension(),
    });

    expect(rows.calls).toMatchObject([
      { key: 'k1', status: 'success' },
      { key: 'k2', status: 'suspended', input: { title: 'x' } },
    ]);
    expect(rows.logs).toEqual([]);
  });

  it('marks the suspended call in place when toolCalls already lists it', () => {
    const rows = codeModeCallRows({
      suspendPayload: suspension({
        toolCalls: [
          { key: 'k2', tool: 'linear.save_issue', status: 'success', input: { title: 'x' } },
          { key: 'k3', tool: 'linear.get_issue', status: 'success' },
        ],
      }),
    });

    expect(rows.calls.map(row => [row.key, row.status])).toEqual([
      ['k2', 'suspended'],
      ['k3', 'success'],
    ]);
    expect(rows.calls[0]?.input).toEqual({ title: 'x' });
  });

  it('marks the latest unfinished row of the tool waiting for approval as suspended', () => {
    const rows = codeModeCallRows({
      progress: [started('k1', 'linear.save_issue', { title: 'a' }), started('k2', 'linear.get_issue')],
      pendingApproval: { tool: 'linear.save_issue', args: { title: 'a' } },
    });

    expect(rows.calls.map(row => [row.key, row.status])).toEqual([
      ['k1', 'suspended'],
      ['k2', 'running'],
    ]);
  });

  it('adds a row for the tool waiting for approval when no row shows it, e.g. after a reload', () => {
    const rows = codeModeCallRows({ pendingApproval: { tool: 'linear.save_issue', args: { title: 'a' } } });

    expect(rows.calls).toEqual([
      { key: 'approval:linear.save_issue', tool: 'linear.save_issue', status: 'suspended', input: { title: 'a' } },
    ]);
  });

  it('draws the final result once the program finished, whatever the suspension left behind', () => {
    const rows = codeModeCallRows({
      result: { success: true, result: 1, toolCalls: [] },
      suspendPayload: suspension(),
      pendingApproval: { tool: 'linear.save_issue' },
    });

    expect(rows.calls).toEqual([]);
  });
});

describe('nestedApproval', () => {
  const call = { toolName: 'execute', code: 'return 1;' };

  it('is nothing for an approval that gates the program itself', () => {
    expect(nestedApproval({ toolName: 'execute', args: { code: 'return 1;' } }, call)).toBeUndefined();
    expect(nestedApproval(undefined, call)).toBeUndefined();
  });

  it('names the nested call when the approval names another tool', () => {
    expect(nestedApproval({ toolName: 'linear.save_issue', args: { title: 'x' } }, call)).toEqual({
      tool: 'linear.save_issue',
      args: { title: 'x' },
    });
  });

  it("names the nested call when the approval's args are not the call's own program", () => {
    expect(nestedApproval({ toolName: 'execute', args: { code: 'return 2;' } }, call)).toEqual({
      tool: 'execute',
      args: { code: 'return 2;' },
    });
  });

  it("trusts core's parentToolName, e.g. a nested tool that shares the Code Mode tool's name and args", () => {
    expect(
      nestedApproval({ toolName: 'execute', args: { code: 'return 1;' }, parentToolName: 'execute' }, call),
    ).toEqual({ tool: 'execute', args: { code: 'return 1;' } });
  });
});

describe("the producer's types", () => {
  it('fit the shapes the card reads', () => {
    const suspension: PsychoscriptSuspendPayload = {
      type: 'code-mode-suspended',
      checkpoint: 'c',
      call: { key: 'k', tool: 't' },
    };
    const result: PsychoscriptCodeModeResult = {
      success: true,
      toolCalls: [{ key: 'k', tool: 't', status: 'success' }],
    };
    const event: PsychoscriptProgressEvent = {
      type: 'data-code-mode-call',
      data: { toolCallId: 'call-1', key: 'k', tool: 't', status: 'running', startedAt: 1 },
      transient: true,
    };

    // Assignments fail to compile when the producer and the card drift apart.
    const asSuspension: CodeModeSuspension = suspension;
    const asResult: CodeModeResult = result;
    const asEvent: CodeModeProgressEvent = event;

    expect(getCodeModeSuspension(asSuspension)).toBe(suspension);
    expect(codeModeCallRows({ result: asResult }).calls).toHaveLength(1);
    expect(reduceCodeModeProgress([asEvent]).calls).toMatchObject([{ key: 'k', status: 'running' }]);
  });
});

describe('summarizeCodeModeInput', () => {
  it('lists scalar arguments as key=value', () => {
    expect(summarizeCodeModeInput({ issueId: 'COR-1683' })).toBe('issueId=COR-1683');
    expect(summarizeCodeModeInput({ limit: 5, open: true, cursor: null })).toBe('limit=5, open=true, cursor=null');
  });

  it('abbreviates nested values, long strings and extra arguments', () => {
    expect(summarizeCodeModeInput({ filter: { a: 1 }, ids: [1], tags: [], meta: {} })).toBe(
      'filter={…}, ids=[…], tags=[], …',
    );
    expect(summarizeCodeModeInput({ body: 'x'.repeat(100) })).toBe(`body=${'x'.repeat(39)}…`);
  });

  it('shows a size-capped input string as it is, clipped', () => {
    expect(summarizeCodeModeInput('{"a":1 …[truncated]')).toBe('{"a":1 …[truncated]');
  });

  it('has no summary for no arguments', () => {
    expect(summarizeCodeModeInput(undefined)).toBeUndefined();
    expect(summarizeCodeModeInput({})).toBeUndefined();
  });
});
