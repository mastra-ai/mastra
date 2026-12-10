import { describe, expect, it } from 'vitest';
import { systemUpdate, toolLoop, toolResult, user } from './__fixtures__/hook-messages.js';
import type { HookMessage, MastraPart } from './contracts.js';
import { applyResult, toUnits } from './units.js';

/** Tool-result ids in `messages` with no tool call before them: what a provider rejects. */
function unansweredResults(messages: HookMessage[]): string[] {
  const calls = new Set<string>();
  const missing: string[] = [];
  for (const message of messages) {
    for (const part of message.content as ReadonlyArray<{ type: string; id?: string }>) {
      if (part.type === 'tool-call' && part.id) calls.add(part.id);
      if (part.type === 'tool-result' && part.id && !calls.has(part.id)) missing.push(part.id);
    }
  }
  return missing;
}

/** Tool calls in `messages` whose result never arrives. */
function unansweredCalls(messages: HookMessage[]): string[] {
  const results = new Set<string>();
  for (const message of messages) {
    for (const part of message.content as ReadonlyArray<{ type: string; id?: string }>) {
      if (part.type === 'tool-result' && part.id) results.add(part.id);
    }
  }
  return messages.flatMap((message) =>
    (message.content as ReadonlyArray<{ type: string; id?: string }>).flatMap((part) =>
      part.type === 'tool-call' && part.id && !results.has(part.id) ? [part.id] : [],
    ),
  );
}

const continuation: HookMessage = { role: 'user', content: [{ type: 'text', text: '<system-reminder>continue</system-reminder>' }] };

describe('toUnits on a tool loop', () => {
  it('makes one unit per stored row and keeps tool messages with their assistant row', () => {
    const { units, passthrough } = toUnits(toolLoop());

    expect(units.map((unit) => [unit.hostId, unit.role, unit.origin, unit.hookIndexes])).toEqual([
      ['msg_01', 'user', 'user', [0]],
      ['msg_02', 'assistant', 'assistant', [1, 2]],
      ['msg_03', 'assistant', 'assistant', [3, 4, 5]],
      ['msg_04', 'assistant', 'assistant', [7]],
      ['msg_05', 'user', 'user', [8]],
    ]);
    // The system update between steps stays where it is and is never mirrored.
    expect(passthrough).toEqual([6]);
  });

  it('folds each call with its result, keeps failed calls as results, and drops reasoning', () => {
    const { units } = toUnits(toolLoop());
    const [, read, editAndTest] = units;

    expect(read!.parts).toEqual([
      { type: 'text', text: 'Reading the test.' },
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'call_read',
          toolName: 'read',
          args: { filePath: 'src/date.test.ts' },
          result: "expect(format(d)).toBe('2026-12-11')",
        },
      },
    ]);
    expect(editAndTest!.parts).toEqual([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'call_edit',
          toolName: 'edit',
          args: { filePath: 'src/date.ts', oldString: 'getDate', newString: 'getUTCDate' },
          result: 'Edit applied.',
        },
      },
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'call_test',
          toolName: 'bash',
          args: { command: 'pnpm test' },
          result: {
            error: { type: 'tool.execution', message: 'Command exited with code 1' },
            content: 'FAIL src/date.test.ts',
          },
          isError: true,
          errorText: 'Command exited with code 1',
        },
      },
    ]);
  });

  it('folds a hosted tool call whose result sits in the assistant message', () => {
    const { units } = toUnits(toolLoop());
    const search = units.find((unit) => unit.hostId === 'msg_04')!;

    expect(search.parts).toEqual([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'srv_search',
          toolName: 'web_search',
          args: { query: 'getUTCDate' },
          result: [{ url: 'https://developer.mozilla.org', title: 'getUTCDate' }],
        },
        providerExecuted: true,
      },
      { type: 'text', text: 'The test used local time. It now uses UTC and passes.' },
    ]);
  });

  it('never leaves a tool invocation in state call', () => {
    const messages: HookMessage[] = [
      user('msg_01', 'run it'),
      { id: 'msg_02', role: 'assistant', content: [{ type: 'tool-call', id: 'call_x', name: 'bash', input: {} }] },
    ];
    const parts = toUnits(messages).units[1]!.parts as Array<Extract<MastraPart, { type: 'tool-invocation' }>>;

    expect(parts[0]!.toolInvocation.state).toBe('result');
    expect(parts[0]!.toolInvocation.isError).toBe(true);
  });

  it('returns the same units for an identical list, as on a retry', () => {
    expect(toUnits(toolLoop())).toEqual(toUnits(toolLoop()));
  });
});

describe('toUnits on messages that are not plain rows', () => {
  it('passes through effort changes, the max-steps notice and id-less user messages', () => {
    const messages: HookMessage[] = [
      user('msg_01', 'go'),
      { role: 'system', content: [{ type: 'effort', effort: 'high', previous: 'medium' }] },
      { id: 'msg_02', role: 'assistant', content: [{ type: 'text', text: 'working' }] },
      { role: 'user', content: [{ type: 'text', text: 'injected by another plugin' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'CRITICAL - MAXIMUM STEPS REACHED' }] },
    ];
    const { units, passthrough } = toUnits(messages);

    expect(units.map((unit) => unit.hostId)).toEqual(['msg_01', 'msg_02']);
    expect(passthrough).toEqual([1, 3, 4]);
  });

  it('marks a compaction checkpoint and keeps its metadata', () => {
    const metadata = { keepID: 'msg_09', 'mastra-om': { cursor: 1_765_000_000_000 } };
    const checkpoint = user(
      'msg_08',
      '<conversation-checkpoint>\nThe following is a summary...\n\n<summary>\nsee observations\n</summary>\n</conversation-checkpoint>',
      metadata,
    );
    const nativeListing = user('msg_10', 'Subagents still running: ...', { 'mastra-om': { cursor: 5 } });
    const { units } = toUnits([checkpoint, user('msg_09', 'next'), nativeListing]);

    expect(units.map((unit) => [unit.hostId, unit.origin])).toEqual([
      ['msg_08', 'checkpoint'],
      ['msg_09', 'user'],
      ['msg_10', 'checkpoint'],
    ]);
    expect(units[0]!.metadata).toEqual(metadata);
  });

  it('maps a pasted image to a file part', () => {
    const image = {
      type: 'media',
      media: { source: { type: 'base64', data: 'iVBORw0KGgo=', mediaType: 'image/png' }, mediaType: 'image/png' },
      filename: 'shot.png',
    };
    const message = { id: 'msg_01', role: 'user', content: [{ type: 'text', text: 'look' }, image] } as unknown as HookMessage;

    expect(toUnits([message]).units[0]!.parts).toEqual([
      { type: 'text', text: 'look' },
      { type: 'file', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    ]);
  });

  it('keeps a reasoning-only row as a unit so it is stored and dropped with its neighbours', () => {
    const message: HookMessage = { id: 'msg_02', role: 'assistant', content: [{ type: 'reasoning', text: 'hmm' }] };

    expect(toUnits([message]).units[0]!.parts).toEqual([{ type: 'step-start' }]);
  });

  it('does not throw on malformed messages from another plugin', () => {
    const junk = [null, 7, { role: 'user' }, { id: 'msg_1', role: 'user', content: 'text' }, { role: 'banana' }];
    const result = toUnits(junk as unknown as HookMessage[]);

    expect(result.units.map((unit) => unit.hostId)).toEqual(['msg_1']);
    expect(result.passthrough).toEqual([0, 1, 2, 4]);
    expect(() => applyResult(junk as unknown as HookMessage[], { units: result.units, survivingIds: new Set() })).not.toThrow();
  });
});

describe('applyResult', () => {
  it('drops an observed prefix without splitting a call from its result', () => {
    const messages = toolLoop();
    const { units } = toUnits(messages);
    const out = applyResult(messages, { units, survivingIds: new Set(['msg_04', 'msg_05']), continuation });

    expect(out).toEqual([messages[6], continuation, messages[7], messages[8]]);
    expect(unansweredResults(out)).toEqual([]);
    expect(unansweredCalls(out)).toEqual([]);
  });

  it('keeps every tool message of a surviving step', () => {
    const messages = toolLoop();
    const { units } = toUnits(messages);
    const out = applyResult(messages, {
      units,
      survivingIds: new Set(['msg_03', 'msg_04', 'msg_05']),
      continuation,
    });

    expect(out).toEqual([continuation, ...messages.slice(3)]);
    expect(unansweredResults(out)).toEqual([]);
  });

  it('returns the list unchanged when everything survives and there is nothing to add', () => {
    const messages = toolLoop();
    const { units } = toUnits(messages);

    expect(applyResult(messages, { units, survivingIds: new Set(units.map((unit) => unit.hostId)) })).toEqual(messages);
  });

  it('drops a tool message with no call when it would land before the continuation', () => {
    const messages: HookMessage[] = [
      toolResult('call_gone', 'read', 'stale'),
      user('msg_01', 'a'),
      { id: 'msg_02', role: 'assistant', content: [{ type: 'text', text: 'b' }] },
      user('msg_03', 'c'),
    ];
    const { units, passthrough } = toUnits(messages);
    const out = applyResult(messages, { units, survivingIds: new Set(['msg_03']), continuation });

    expect(passthrough).toEqual([0]);
    expect(out).toEqual([continuation, messages[3]]);
  });

  it('keeps tool messages that follow an id-less assistant message', () => {
    const messages: HookMessage[] = [
      user('msg_01', 'a'),
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_w', name: 'read', input: {} }] },
      toolResult('call_w', 'read', 'window'),
      user('msg_02', 'b'),
    ];
    const { units } = toUnits(messages);
    const out = applyResult(messages, { units, survivingIds: new Set(['msg_02']), continuation });

    expect(out).toEqual([messages[1], messages[2], continuation, messages[3]]);
    expect(unansweredResults(out)).toEqual([]);
  });

  it('appends the continuation when no unit survives', () => {
    const messages = [user('msg_01', 'a'), systemUpdate('note')];
    const { units } = toUnits(messages);

    expect(applyResult(messages, { units, survivingIds: new Set(), continuation })).toEqual([messages[1], continuation]);
  });
});
