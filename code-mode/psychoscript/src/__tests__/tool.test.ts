/**
 * The standalone `execute` tool over an explicit tool record, called the way the agent loop calls it.
 */
import { createTool } from '@mastra/core/tools';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { TRUNCATION_MARKER } from '../limits';
import { createPsychoscriptTool } from '../tool';
import type { CodeModeProgressEvent, PsychoscriptCodeModeResult, PsychoscriptToolOptions } from '../types';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function inventoryTools() {
  const ran: string[] = [];
  let active = 0;
  let maxActive = 0;
  let hangListening!: () => void;
  const hanging = new Promise<void>(resolve => (hangListening = resolve));
  const tools = {
    getStock: createTool({
      id: 'getStock',
      description: 'Get the stock level of a product by SKU',
      inputSchema: z.object({ sku: z.string() }),
      outputSchema: z.object({ sku: z.string(), units: z.number() }),
      execute: async ({ sku }) => {
        ran.push(sku);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await sleep(20);
        active -= 1;
        if (sku === 'gone') throw new Error(`SKU ${sku} was discontinued`);
        return { sku, units: sku.length };
      },
    }),
    'delete-product': createTool({
      id: 'delete-product',
      description: 'Delete a product from the catalog',
      inputSchema: z.object({ sku: z.string() }),
      requireApproval: true,
      execute: async ({ sku }) => {
        ran.push(`deleted ${sku}`);
        return { deleted: true };
      },
    }),
    hang: createTool({
      id: 'hang',
      description: 'Never finishes until aborted',
      inputSchema: z.object({}),
      execute: async (_input, ctx) =>
        new Promise((_resolve, reject) => {
          ctx.abortSignal?.addEventListener('abort', () => {
            ran.push('hang aborted');
            reject(new Error('aborted'));
          });
          hangListening();
        }),
    }),
    bigReport: createTool({
      id: 'bigReport',
      description: 'Return a large report',
      inputSchema: z.object({ size: z.number() }),
      execute: async ({ size }) => ({ text: 'x'.repeat(size) }),
    }),
  };
  /** `hanging` resolves once `hang` listens for the abort. */
  return { tools, ran, maxActive: () => maxActive, hanging };
}

async function run(
  code: string,
  options: Partial<PsychoscriptToolOptions> = {},
  tools = inventoryTools().tools,
  abortSignal?: AbortSignal,
) {
  const events: CodeModeProgressEvent[] = [];
  // Called directly, outside an agent run: no tool call id, so no checkpoints.
  const tool = createPsychoscriptTool({ tools, ...options });
  const result = (await tool.execute!({ code }, {
    abortSignal,
    writer: { write: async (event: CodeModeProgressEvent) => void events.push(event) },
  } as never)) as PsychoscriptCodeModeResult;
  return { result, events };
}

const callEvents = (events: CodeModeProgressEvent[]) => events.map(event => event.data);

describe('nested tool errors', () => {
  it('lets the program catch a failing tool and keep going', async () => {
    const { result } = await run(`
      try {
        await tools.getStock({ sku: 'gone' });
      } catch (error) {
        return 'caught: ' + error.message;
      }
    `);
    expect(result).toMatchObject({ success: true, result: 'caught: SKU gone was discontinued' });
    expect(result.toolCalls).toEqual([
      expect.objectContaining({ tool: 'getStock', status: 'error', error: { message: 'SKU gone was discontinued' } }),
    ]);
  });

  it('fails the program with the tool error when the program does not catch it', async () => {
    const { result } = await run(`
      const ok = await tools.getStock({ sku: 'abc' });
      await tools.getStock({ sku: 'gone' });
      return ok;
    `);
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('SKU gone was discontinued');
    expect(result.error?.line).toBe(3);
    expect(result.toolCalls?.map(call => call.status)).toEqual(['success', 'error']);
  });

  it('reports invalid tool input as a catchable error instead of running the tool', async () => {
    const { tools, ran } = inventoryTools();
    const { result } = await run(`try { await tools.getStock({ sku: 42 }) } catch (e) { return e.message }`, {}, tools);
    expect(result.success).toBe(true);
    expect(String(result.result)).toMatch(/sku/);
    expect(ran).toEqual([]);
  });

  it('refuses tools that require approval, without running them', async () => {
    const { tools, ran } = inventoryTools();
    const { result } = await run(
      `try { await tools["delete-product"]({ sku: 'abc' }) } catch (e) { return e.message }`,
      {},
      tools,
    );
    expect(result.result).toContain('requires approval');
    expect(ran).toEqual([]);
  });

  it('names close matches when the program calls a tool that does not exist', async () => {
    const { result } = await run(`return await tools.getStocks({ sku: 'a' })`);
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('tools.getStocks is not a tool. Did you mean tools.getStock?');
  });
});

describe('concurrency and limits', () => {
  it('runs Promise.all calls at once, up to maxConcurrentCalls', async () => {
    const unlimited = inventoryTools();
    const code = `return (await Promise.all(['a','bb','ccc','dddd'].map(sku => tools.getStock({ sku })))).map(s => s.units)`;
    expect((await run(code, {}, unlimited.tools)).result.result).toEqual([1, 2, 3, 4]);
    expect(unlimited.maxActive()).toBe(4);

    const limited = inventoryTools();
    const { result } = await run(code, { limits: { maxConcurrentCalls: 2 } }, limited.tools);
    expect(result.result).toEqual([1, 2, 3, 4]);
    expect(limited.maxActive()).toBe(2);
  });

  it('fails the whole program past maxCalls, even when the program catches the error', async () => {
    const { tools, ran } = inventoryTools();
    const { result } = await run(
      `
      for (const sku of ['a', 'b', 'c', 'd']) {
        try { await tools.getStock({ sku }) } catch {}
      }
      return 'finished'
    `,
      { limits: { maxCalls: 2 } },
      tools,
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: 'PsychoscriptLimitError' });
    expect(result.error?.message).toContain('maxCalls');
    expect(ran).toEqual(['a', 'b']);
  });

  it('stops a program waiting on a tool when the run is aborted, and aborts the tool', async () => {
    const { tools, ran, hanging } = inventoryTools();
    const controller = new AbortController();
    void hanging.then(() => controller.abort());
    const { result, events } = await run(
      `const s = await tools.getStock({ sku: 'a' }); return await tools.hang({})`,
      {},
      tools,
      controller.signal,
    );
    expect(result).toMatchObject({ success: false, error: { name: 'AbortError' } });
    expect(ran).toContain('hang aborted');
    expect(result.toolCalls?.map(call => [call.tool, call.status, call.error?.name])).toEqual([
      ['getStock', 'success', undefined],
      ['hang', 'error', 'AbortError'],
    ]);
    // The row the client saw start also ends.
    expect(callEvents(events).map(e => e.status)).toEqual(['running', 'success', 'running', 'error']);
  });

  it('reports calls still running when the program throws as interrupted', async () => {
    const { tools, ran } = inventoryTools();
    const { result } = await run(
      `tools.hang({}); await tools.getStock({ sku: 'a' }); throw new Error('stop')`,
      {},
      tools,
    );
    expect(result).toMatchObject({ success: false });
    expect(result.error?.message).toContain('stop');
    expect(result.toolCalls?.map(call => [call.tool, call.status, call.error?.name])).toEqual([
      ['hang', 'error', 'Interrupted'],
      ['getStock', 'success', undefined],
    ]);
    await sleep(10);
    expect(ran).toContain('hang aborted');
  });

  it('stops a program stuck in a loop after timeoutMs of interpreter time', async () => {
    const { result } = await run(`while (true) {}`, { limits: { timeoutMs: 200 } });
    expect(result).toMatchObject({ success: false, error: { name: 'TimeoutExceeded' } });
  });

  // psychoscript counts the time a run spends waiting on host calls as active time.
  it('ends a program waiting on a hung tool at timeoutMs and reports the call as timed out', async () => {
    const { tools, ran } = inventoryTools();
    const { result } = await run(`return await tools.hang({})`, { limits: { timeoutMs: 150 } }, tools);
    expect(result).toMatchObject({ success: false, error: { name: 'TimeoutExceeded' } });
    expect(result.toolCalls?.map(call => [call.tool, call.status, call.error?.name])).toEqual([
      ['hang', 'error', 'TimeoutError'],
    ]);
    expect(ran).toContain('hang aborted');
  });

  it('fails the program when a nested result is over maxResultBytes', async () => {
    const { result } = await run(`try { await tools.bigReport({ size: 5000 }) } catch {} return 'kept going'`, {
      limits: { maxResultBytes: 1000 },
    });
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('maxResultBytes');
  });

  it("cuts a return value over maxOutputBytes to psychoscript's notice, and leaves the logs no room", async () => {
    const { result } = await run(`console.log('before'); return 'y'.repeat(10000)`, {
      limits: { maxOutputBytes: 100 },
    });
    expect(result.success).toBe(true);
    expect(result.result).toMatch(
      /^"y+ \[result truncated: 10002 bytes exceeds the 100-byte output limit; return a smaller value\]$/,
    );
    expect(result.logs).toEqual(['[logs truncated: showing 0 of 1 lines]']);
  });

  it('keeps the log lines that fit in maxOutputBytes after the return value', async () => {
    const { result } = await run(`for (let i = 0; i < 50; i++) console.log('line', i); return 'ok'`, {
      limits: { maxOutputBytes: 40 },
    });
    // `"ok"` takes 4 bytes; each line costs its bytes plus one.
    expect(result).toMatchObject({ success: true, result: 'ok' });
    expect(result.logs).toEqual([
      'line 0',
      'line 1',
      'line 2',
      'line 3',
      'line 4',
      '[logs truncated: showing 5 of 50 lines]',
    ]);
  });

  it("returns the program's console output as psychoscript formats it", async () => {
    const { result } = await run(`
      console.log('plain', 1, { a: [1, 'x'] });
      console.info('info');
      console.debug('debug');
      console.warn('careful');
      console.error('broken');
      return 1;
    `);
    expect(result.logs).toEqual(['plain 1 {"a":[1,"x"]}', 'info', '[debug] debug', '[warn] careful', '[error] broken']);
  });

  it('keeps the logs of a program that fails', async () => {
    const { result } = await run(`console.log('step 1'); throw new Error('stop')`);
    expect(result).toMatchObject({ success: false, logs: ['step 1'] });
  });

  it('fails a return value nested deeper than maxValueDepth', async () => {
    const code = `return [[[[1]]]]`;
    expect((await run(code)).result).toMatchObject({ success: true, result: [[[[1]]]] });
    expect((await run(code, { limits: { maxValueDepth: 2 } })).result).toMatchObject({ success: false });
  });

  it('truncates large inputs and outputs in progress events and toolCalls', async () => {
    const { result, events } = await run(`return (await tools.bigReport({ size: 2000 })).text.length`, {
      limits: { maxEventValueBytes: 200 },
    });
    expect(result.result).toBe(2000);
    const ended = callEvents(events).find(e => e.status === 'success') as { output: unknown };
    expect(typeof ended.output).toBe('string');
    expect((ended.output as string).endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(result.toolCalls?.[0]?.output).toBe(ended.output);
  });

  it('counts the calls left out of toolCalls by maxToolCallsBytes', async () => {
    const code = `
      for (const sku of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) await tools.getStock({ sku });
      return 'done'
    `;
    const all = await run(code);
    expect(all.result.toolCalls).toHaveLength(8);
    expect(all.result).not.toHaveProperty('toolCallsOmitted');

    const capped = await run(code, { limits: { maxToolCallsBytes: 400 } });
    const kept = capped.result.toolCalls ?? [];
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length + capped.result.toolCallsOmitted!).toBe(8);
    expect(JSON.stringify(kept).length).toBeLessThanOrEqual(400);
  });

  it('keeps a truncated value within maxEventValueBytes as JSON, escapes included', async () => {
    const quotes = createTool({
      id: 'quotes',
      description: 'Returns text that JSON escapes',
      inputSchema: z.object({}),
      execute: async () => ({ text: '"\\'.repeat(500) }),
    });
    for (const maxEventValueBytes of [100, 5]) {
      const { result, events } = await run(`await tools.quotes({}); return 1`, { limits: { maxEventValueBytes } }, {
        quotes,
      } as never);
      const ended = callEvents(events).find(e => e.status === 'success') as { output?: unknown };
      for (const output of [ended.output, result.toolCalls?.[0]?.output]) {
        expect(Buffer.byteLength(JSON.stringify(output ?? ''))).toBeLessThanOrEqual(maxEventValueBytes);
      }
    }
  });

  it('keeps nested error messages in events and toolCalls within maxEventValueBytes as JSON, escapes included', async () => {
    const message = '"\\'.repeat(300);
    const failing = createTool({
      id: 'failing',
      description: 'Fails with a message JSON escapes',
      inputSchema: z.object({}),
      execute: async () => {
        throw new Error(message);
      },
    });
    for (const maxEventValueBytes of [100, 5]) {
      const { result, events } = await run(
        `try { await tools.failing({}) } catch {} return 1`,
        { limits: { maxEventValueBytes } },
        {
          failing,
        } as never,
      );
      const ended = callEvents(events).find(e => e.status === 'error') as {
        error: { message: string };
      };
      for (const capped of [ended.error.message, result.toolCalls?.[0]?.error?.message ?? '']) {
        expect(Buffer.byteLength(JSON.stringify(capped))).toBeLessThanOrEqual(maxEventValueBytes);
        // Cut from the message itself, not from its JSON text.
        expect(message.startsWith(capped.replace(TRUNCATION_MARKER, ''))).toBe(true);
        expect(capped.endsWith(TRUNCATION_MARKER)).toBe(maxEventValueBytes === 100);
      }
    }

    // `error.message` is required: when not even an empty one fits, the error is left out.
    for (const maxEventValueBytes of [1, 0]) {
      const { result, events } = await run(
        `try { await tools.failing({}) } catch {} return 1`,
        { limits: { maxEventValueBytes } },
        {
          failing,
        } as never,
      );
      const ended = callEvents(events).find(e => e.status === 'error');
      expect(ended).toBeDefined();
      expect(ended).not.toHaveProperty('error');
      expect(result.toolCalls?.[0]).toMatchObject({ tool: 'failing', status: 'error' });
      expect(result.toolCalls?.[0]).not.toHaveProperty('error');
    }
  });

  it('keeps toolCalls within maxToolCallsBytes when calls fail with long errors', async () => {
    const loud = createTool({
      id: 'loud',
      description: 'Fails with a long message',
      inputSchema: z.object({ n: z.number() }),
      execute: async () => {
        throw new Error('x'.repeat(5000));
      },
    });
    const { result } = await run(
      `for (let n = 0; n < 5; n++) { try { await tools.loud({ n }) } catch {} } return 'done'`,
      { limits: { maxToolCallsBytes: 300 } },
      { loud } as never,
    );
    const kept = result.toolCalls ?? [];
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length + (result.toolCallsOmitted ?? 0)).toBe(5);
    expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThanOrEqual(300);
    expect(kept[0]).toMatchObject({ tool: 'loud', status: 'error', error: { message: TRUNCATION_MARKER } });
  });

  it('rejects invalid limits before anything runs', () => {
    const base = { tools: {} };
    expect(() => createPsychoscriptTool({ ...base, limits: { maxCalls: 0 } })).toThrow(/"limits\.maxCalls"/);
    expect(() => createPsychoscriptTool({ ...base, limits: { timeoutMs: 1.5 } })).toThrow(/"limits\.timeoutMs"/);
    expect(() => createPsychoscriptTool({ ...base, limits: { maxValueDepth: 0 } })).toThrow(/"limits\.maxValueDepth"/);
    expect(() => createPsychoscriptTool({ ...base, limits: { maxValueDepth: 257 } })).toThrow(/at most 256/);
    expect(() => createPsychoscriptTool({ ...base, checkpoints: { intervalMs: 0 } })).toThrow(
      /"checkpoints\.intervalMs"/,
    );
    expect(() => createPsychoscriptTool({ ...base, isolation: 'thread' as never })).toThrow(/isolation/);
    expect(() =>
      createPsychoscriptTool({ ...base, isolation: 'in-process', workerOptions: { memoryLimitMb: 64 } }),
    ).toThrow(/workerOptions/);
    expect(() => createPsychoscriptTool({ ...base, isolation: 'worker', workerOptions: { memoryLimitMb: 0 } })).toThrow(
      /workerOptions\.memoryLimitMb/,
    );
  });
});

describe("a nested tool's toModelOutput", () => {
  it("fails the program's use of the call, but keeps the call successful with its raw output, when it throws", async () => {
    const tools = {
      brokenView: createTool({
        id: 'brokenView',
        description: 'Its model view throws',
        inputSchema: z.object({}),
        execute: async () => ({ raw: 1 }),
        toModelOutput: () => {
          throw new Error('view failed');
        },
      }),
    };
    const { result } = await run(
      `try { await tools.brokenView({}) } catch (e) { return e.message }`,
      {},
      tools as never,
    );
    expect(result.result).toBe('view failed');
    expect(result.toolCalls).toEqual([
      expect.objectContaining({ tool: 'brokenView', status: 'success', output: { raw: 1 } }),
    ]);
  });

  it('throws an error-text model view in the program', async () => {
    const tools = {
      refusing: createTool({
        id: 'refusing',
        description: 'Its model view is an error',
        inputSchema: z.object({}),
        execute: async () => ({ raw: 1 }),
        toModelOutput: () => ({ type: 'error-text', value: 'not for you' }),
      }),
    };
    const { result } = await run(`try { await tools.refusing({}) } catch (e) { return e.message }`, {}, tools as never);
    expect(result.result).toBe('not for you');
  });
});

describe('programs the model sends in a form psychoscript cannot run as is', () => {
  it('runs a program wrapped in a single markdown code fence', async () => {
    for (const code of [
      "```js\nconst s = await tools.getStock({ sku: 'ab' });\nreturn s.units;\n```",
      "\n  ```javascript\nconst s = await tools.getStock({ sku: 'ab' });\nreturn s.units;\n```\n",
      "```\nconst s = await tools.getStock({ sku: 'ab' });\nreturn s.units;\n```",
    ]) {
      const { result } = await run(code);
      expect(result).toMatchObject({ success: true, result: 2 });
    }
  });

  it('leaves fences inside the program alone', async () => {
    const code = 'const md = "```js\\nx\\n```";\nreturn md;';
    const { result } = await run(code);
    expect(result).toMatchObject({ success: true, result: '```js\nx\n```' });

    const wrapped = '```js\nreturn "```";\n```';
    expect((await run(wrapped)).result).toMatchObject({ success: true, result: '```' });
  });

  it("puts psychoscript's suggestions for a syntax error in the message the model reads", async () => {
    const { result } = await run('class A { #x = 1 }\nreturn 1;');
    expect(result.success).toBe(false);
    expect(result.error?.name).toBe('UnsupportedSyntax');
    expect(result.error?.message).toContain('Private class members (#name) are not supported');
    expect(result.error?.message).toContain('\nThis is a restricted JavaScript-like language.');
  });
});

describe('describe and search', () => {
  it('describes a tool input and output as TypeScript-like types', async () => {
    const { result } = await run(`return describe('getStock')`);
    expect(result.result).toEqual({
      name: 'getStock',
      description: 'Get the stock level of a product by SKU',
      signature: 'tools.getStock(input: { sku: string }): Promise<{ sku: string; units: number }>',
      input: '{ sku: string }',
      output: '{ sku: string; units: number }',
    });
  });

  it('finds tools by keyword and uses bracket paths for names that are not identifiers', async () => {
    const { result } = await run(`return [search('stock level'), describe('delete-product').signature]`);
    const [found, signature] = result.result as [Array<{ name: string }>, string];
    expect(found[0]?.name).toBe('getStock');
    expect(signature).toMatch(/^tools\["delete-product"\]\(input: \{ sku: string \}\)/);
  });

  it('throws a catchable error for an unknown tool name', async () => {
    const { result } = await run(`try { describe('nope') } catch (e) { return e.message }`);
    expect(result.result).toContain('No tool named "nope"');
  });
});
