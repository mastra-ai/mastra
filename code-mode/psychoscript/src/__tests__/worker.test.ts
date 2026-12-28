/**
 * `isolation: 'worker'` on a server shared by tenants: a program that runs away (fills memory, or
 * blocks in a regular expression) fails on its own while the process keeps serving. Runs in the
 * `worker` test project, whose setup also checks that every worker has exited after each test.
 */
import { InMemoryServerCache } from '@mastra/core/cache';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { workers } from '../test-utils/worker-isolation';
import { createPsychoscriptTool } from '../tool';
import type { PsychoscriptCodeModeResult, PsychoscriptToolOptions } from '../types';

const getOrder = createTool({
  id: 'getOrder',
  description: 'Get an order by id',
  inputSchema: z.object({ id: z.string() }),
  execute: async ({ id }) => ({ id, total: 100 }),
});

async function run(code: string, options: Partial<PsychoscriptToolOptions> = {}, context: object = {}) {
  const tool = createPsychoscriptTool({ tools: { getOrder }, isolation: 'worker', ...options });
  return (await tool.execute!({ code }, context as never)) as PsychoscriptCodeModeResult;
}

/**
 * While `work` runs: the longest the main thread's event loop went without running a 10 ms timer,
 * and how far the process's memory (the worker's included) grew.
 */
async function watchMainThread<T>(work: () => Promise<T>) {
  const rssBefore = process.memoryUsage.rss();
  let peakRss = rssBefore;
  let last = performance.now();
  let gapMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    gapMs = Math.max(gapMs, now - last);
    last = now;
    peakRss = Math.max(peakRss, process.memoryUsage.rss());
  }, 10);
  try {
    const value = await work();
    return { value, gapMs, rssGrowthMb: (peakRss - rssBefore) / 1024 / 1024 };
  } finally {
    clearInterval(timer);
  }
}

/**
 * How a program that outgrows its heap limit ends. Node.js ignores a worker's heap limit when the
 * process itself runs with `--max-old-space-size`, as CI does through `NODE_OPTIONS`, and a worker
 * can't be given its own value for that flag. The program then runs until its time limit stops it.
 */
const heapLimitIgnored = /--max[-_]old[-_]space[-_]size/.test(
  [process.env.NODE_OPTIONS ?? '', ...process.execArgv].join(' '),
);
const stoppedByHeapLimit = heapLimitIgnored
  ? expect.stringMatching(/^(MemoryLimitExceeded|TimeoutExceeded)$/)
  : 'MemoryLimitExceeded';

/**
 * Fills the heap with about 400 MB of small objects, far past the heap limits below, then loops
 * without allocating until the time limit. Unbounded, the loop takes gigabytes when the heap limit
 * is ignored, and a worker stopped during a major garbage collection of that heap exits only once
 * the collection ends, seconds later on one busy CPU: past the setup's check that it has exited.
 * Many small objects: on Node.js 24, a worker that reaches its heap limit while building large
 * strings can abort the whole process (nodejs/node#47224), which would take the test run down.
 */
const fillHeap = `const items = []; while (items.length < 1000000) items.push({ i: items.length, s: 'v' + items.length }); while (true) {}`;

describe('a program in a worker thread', () => {
  it('calls tools on the main thread and returns their results', async () => {
    const result = await run(`
      const order = await tools.getOrder({ id: 'a' });
      console.log(describe('getOrder').signature);
      return { total: order.total, found: search('order').map(tool => tool.name) };
    `);

    expect(result).toMatchObject({
      success: true,
      result: { total: 100, found: ['getOrder'] },
      logs: ['tools.getOrder(input: { id: string }): Promise<unknown>'],
      toolCalls: [expect.objectContaining({ tool: 'getOrder', status: 'success' })],
    });
  });

  it('fails a program that fills its heap past memoryLimitMb, and the next program runs', async () => {
    const {
      value: result,
      gapMs,
      rssGrowthMb,
    } = await watchMainThread(() =>
      run(fillHeap, {
        workerOptions: { memoryLimitMb: 64 },
        // Ends the program when the heap limit is ignored.
        limits: { timeoutMs: 5_000 },
      }),
    );

    expect(result).toMatchObject({ success: false, error: { name: stoppedByHeapLimit } });
    if (result.error?.name === 'MemoryLimitExceeded') {
      expect(result.error.message).toContain('64 MB');
      expect(rssGrowthMb).toBeLessThan(1024);
    }
    expect(gapMs).toBeLessThan(200);
    expect(await run('return 1 + 1')).toMatchObject({ success: true, result: 2 });
  });

  it('applies workerOptions.resourceLimits over the heap limit memoryLimitMb sets', async () => {
    const { value: result, rssGrowthMb } = await watchMainThread(() =>
      run(fillHeap, {
        workerOptions: { memoryLimitMb: 1024, resourceLimits: { maxOldGenerationSizeMb: 48 } },
        limits: { timeoutMs: 5_000 },
      }),
    );

    expect(result).toMatchObject({ success: false, error: { name: stoppedByHeapLimit } });
    // Stopped near 48 MB of heap, long before 1024.
    if (result.error?.name === 'MemoryLimitExceeded') expect(rssGrowthMb).toBeLessThan(512);
  });

  it('fails a program that fills memory with binary buffers, which the heap limit does not count', async () => {
    const {
      value: result,
      gapMs,
      rssGrowthMb,
    } = await watchMainThread(() =>
      // A bounded loop, 1 GB at most: unchecked, the program returns and the test fails without
      // taking the machine's memory. The time limit is generous so that a slow machine still
      // reaches the memory check first.
      run(
        `const chunks = []; for (let i = 0; i < 100; i++) chunks.push(new Uint8Array(10_000_000).fill(1)); return chunks.length;`,
        { workerOptions: { memoryLimitMb: 64 }, limits: { timeoutMs: 30_000 } },
      ),
    );

    expect(result).toMatchObject({ success: false, error: { name: 'MemoryLimitExceeded' } });
    // Checked every 20 ms, so it overshoots by what the program allocates until the check runs,
    // longer on a busy machine.
    expect(rssGrowthMb).toBeLessThan(1536);
    expect(gapMs).toBeLessThan(200);
  });

  it('stops a program blocked in a regular expression while the main thread keeps running', async () => {
    const started = performance.now();
    const { value: result, gapMs } = await watchMainThread(() =>
      // Takes about 10 s on V8; the interpreter can't interrupt a match.
      run(`return /(a+)+$/.test('a'.repeat(30) + 'b');`, { limits: { timeoutMs: 500 } }),
    );

    expect(result).toMatchObject({ success: false, error: { name: 'TimeoutExceeded' } });
    expect(result.error?.message).toContain('stopped responding');
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(gapMs).toBeLessThan(200);
  });

  it('checkpoints and stops the worker when the caller aborts, and a new worker resumes the program', async () => {
    const cache = new InMemoryServerCache();
    const steps: number[] = [];
    let hangRuns = 0;
    let hanging!: () => void;
    const hangStarted = new Promise<void>(resolve => (hanging = resolve));
    const tools = {
      step: createTool({
        id: 'step',
        description: 'A step with a side effect',
        inputSchema: z.object({ n: z.number() }),
        execute: async ({ n }) => {
          steps.push(n);
          return n;
        },
      }),
      hang: createTool({
        id: 'hang',
        description: 'Runs until aborted the first time',
        inputSchema: z.object({}),
        execute: async (_input, ctx) => {
          hangRuns += 1;
          if (hangRuns > 1) return 'resumed';
          hanging();
          return new Promise((_resolve, reject) =>
            ctx.abortSignal?.addEventListener('abort', () => reject(new Error('aborted'))),
          );
        },
      }),
    };
    const code = 'const a = await tools.step({ n: 1 }); const b = await tools.hang({}); return [a, b];';
    const context = (abortSignal?: AbortSignal) => ({
      runId: 'run-1',
      abortSignal,
      agent: { toolCallId: 'call-exec', messages: [], getMessages: () => [], suspend: async () => {} },
    });
    const startedBefore = workers.started;

    const controller = new AbortController();
    const first = run(code, { tools, checkpoints: { cache } }, context(controller.signal));
    await hangStarted;
    controller.abort();

    expect(await first).toMatchObject({ success: false, error: { name: 'AbortError' } });
    await vi.waitFor(() => expect(workers.live.size).toBe(0));
    const resumed = await run(code, { tools, checkpoints: { cache } }, context());

    expect(resumed).toMatchObject({ success: true, result: [1, 'resumed'] });
    expect(steps).toEqual([1]);
    expect(workers.started - startedBefore).toBe(2);
  });
});
