/**
 * Regression tests for #26841: a new `stream({ untilIdle: true })` on a thread
 * aborts the earlier run's idle wrapper (acquireStreamSlot), but the new
 * wrapper only tracked task IDs from `background-task-started/running/resumed`
 * chunks it saw itself. A task started by the aborted run was never tracked,
 * so the new wrapper closed after its first turn and the task's completion
 * woke nobody — the agent never reported the result.
 *
 * The idle loop must adopt still-running/pending tasks for its scope when it
 * starts, and must not re-adopt a task whose terminal event it already saw.
 */
import { describe, expect, it, vi } from 'vitest';
import { buildContinuationDirective, runIdleLoop } from './stream-until-idle-helpers';

const textChunks = (text: string) => [
  { type: 'text-delta', payload: { text } },
  { type: 'finish', payload: {} },
];

function streamOf(chunks: unknown[]): ReadableStream<any> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function makeAgent() {
  return {
    id: 'idle-agent',
    getDefaultOptions: () => ({}),
    getMemory: async () => ({}) as any,
  };
}

function makeBgStream() {
  let controller!: ReadableStreamDefaultController<any>;
  const stream = new ReadableStream<any>({
    start(c) {
      controller = c;
    },
  });
  return { stream, push: (chunk: unknown) => controller.enqueue(chunk), close: () => controller.close() };
}

const completedChunk = (taskId: string) => ({
  type: 'background-task-completed',
  payload: { taskId, toolCallId: `call-${taskId}`, toolName: 'long-job' },
});

const runIdleLoopWithDeps = (deps: {
  listTasks: (filter: any) => Promise<{ tasks: Array<{ id: string }>; total: number }>;
  bgStream: ReadableStream<any>;
  subscribeGate?: Promise<void>;
  activeStreams?: Map<string, any>;
  getTask?: (taskId: string) => Promise<Record<string, unknown> | null>;
  maxIdleMs?: number;
  firstTurn?: () => Promise<{ fullStream: ReadableStream<any>; runId?: string }>;
  streamForContinuation: (opts: Record<string, any>) => Promise<{ fullStream: ReadableStream<any>; runId?: string }>;
  streamOptions?: Record<string, any>;
}) =>
  runIdleLoop(
    makeAgent(),
    deps.streamOptions ?? { memory: { thread: 'thread-1', resource: 'user-1' } },
    {
      activeStreams: deps.activeStreams ?? new Map(),
      bgManager: {
        config: { untilIdleMaxIdleMs: deps.maxIdleMs },
        listTasks: deps.listTasks,
        getTask: deps.getTask ?? (async () => null),
        stream: (opts?: { onSubscribed?: () => void }) => {
          if (deps.subscribeGate) void deps.subscribeGate.then(() => opts?.onSubscribed?.());
          else opts?.onSubscribed?.();
          return deps.bgStream;
        },
      } as any,
    },
    deps.firstTurn ?? (async () => ({ fullStream: streamOf(textChunks('first answer')), runId: 'run-1' })),
    deps.streamForContinuation,
    (_first, ctx) => ctx,
  );

async function drain(stream: ReadableStream<any>): Promise<any[]> {
  const reader = stream.getReader();
  const chunks: any[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return chunks;
}

describe('runIdleLoop detaches pending durable continuations (COR-1489)', () => {
  for (const abortAfterDetach of [false, true]) {
    it(`a late continuation ${abortAfterDetach ? 'still honors explicit cancellation' : 'only loses its observer'}`, async () => {
      const bg = makeBgStream();
      const pending = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const signal = new AbortController();
      const activeStreams = new Map<string, () => void>();
      const cleanup = vi.fn();
      const abort = vi.fn();
      const continuation = vi.fn(async () => {
        pending.resolve();
        await release.promise;
        return {
          runId: 'late-run',
          fullStream: streamOf(textChunks('final answer')),
        };
      });
      const ctx = await runIdleLoop(
        makeAgent(),
        { memory: { thread: 'thread-1', resource: 'user-1' }, abortSignal: signal.signal },
        {
          activeStreams,
          bgManager: {
            config: {},
            listTasks: async () => ({ tasks: [{ id: 'task-1' }], total: 1 }),
            stream: (opts?: { onSubscribed?: () => void }) => (opts?.onSubscribed?.(), bg.stream),
          } as any,
        },
        async () => ({ fullStream: streamOf(textChunks('first answer')), runId: 'first-run' }),
        continuation,
        (_first, context) => context,
        { detachOnCancel: true, onAbortActive: abort, onForceClose: cleanup },
      );
      const reader = ctx.combinedStream.getReader();
      while ((await reader.read()).value?.type !== 'finish') {
        /* drain first segment */
      }
      bg.push(completedChunk('task-1'));
      await pending.promise;
      await reader.cancel();
      expect(activeStreams.size).toBe(2);
      expect(cleanup).not.toHaveBeenCalled();
      if (abortAfterDetach) signal.abort();
      release.resolve();
      if (abortAfterDetach) {
        await vi.waitFor(() => expect(abort).toHaveBeenCalledTimes(2));
        expect(cleanup).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(activeStreams.size).toBe(0));
        expect(cleanup).not.toHaveBeenCalled();
        expect(abort).not.toHaveBeenCalled();
      }
      expect(activeStreams.size).toBe(0);
      expect(continuation).toHaveBeenCalledTimes(1);
    });
  }
});

describe('runIdleLoop adopts tasks started by a prior wrapper (#26841)', () => {
  it('stays open for a pre-existing running task and runs a continuation when it completes', async () => {
    const bg = makeBgStream();
    const continuation = vi.fn(async () => ({
      fullStream: streamOf(textChunks('continuation answer')),
      runId: 'run-2',
    }));

    // The task is already running in storage; its 'running' event predates
    // this wrapper's subscription, so only the startup lookup can find it.
    // Push its completion as soon as the lookup happens — on main the lookup
    // never happens and the wrapper closes after the first turn.
    const listTasks = vi.fn(async (filter: any) => {
      expect(filter).toMatchObject({ agentId: 'idle-agent', threadId: 'thread-1', resourceId: 'user-1' });
      queueMicrotask(() => bg.push(completedChunk('task-orphan')));
      return { tasks: [{ id: 'task-orphan' }], total: 1 };
    });

    const ctx = await runIdleLoopWithDeps({ listTasks, bgStream: bg.stream, streamForContinuation: continuation });
    const chunks = await drain(ctx.combinedStream);

    expect(listTasks).toHaveBeenCalledTimes(1);
    expect(continuation).toHaveBeenCalledTimes(1);
    const texts = chunks.filter(c => c.type === 'text-delta').map(c => c.payload.text);
    expect(texts).toContain('continuation answer');
  });

  it('keeps the wrapper open past the first idle evaluation for an adopted task', async () => {
    const bg = makeBgStream();
    const continuation = vi.fn(async () => ({
      fullStream: streamOf(textChunks('continuation answer')),
      runId: 'run-2',
    }));
    const listTasks = vi.fn(async () => ({ tasks: [{ id: 'task-orphan' }], total: 1 }));

    const ctx = await runIdleLoopWithDeps({ listTasks, bgStream: bg.stream, streamForContinuation: continuation });

    // Read until the first turn has fully finished, then flush the macrotask
    // queue so the first idle evaluation has run. Only the adopted task in
    // runningTaskIds keeps the wrapper open here — a completion queued during
    // the lookup would pass even if adoption discarded the lookup result.
    const reader = ctx.combinedStream.getReader();
    const chunks: any[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      if (value?.type === 'finish') break;
    }
    await new Promise(resolve => setImmediate(resolve));
    expect(continuation).not.toHaveBeenCalled();

    bg.push(completedChunk('task-orphan'));
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }

    expect(continuation).toHaveBeenCalledTimes(1);
    const texts = chunks.filter(c => c.type === 'text-delta').map(c => c.payload.text);
    expect(texts).toContain('continuation answer');
  });

  it('does not re-adopt a task whose terminal event arrived during the lookup', async () => {
    const bg = makeBgStream();
    const continuation = vi.fn(async () => ({
      fullStream: streamOf(textChunks('continuation answer')),
      runId: 'run-2',
    }));

    // Deliver the completion BEFORE the (stale) lookup resolves: the task must
    // not be re-added to the running set, or the wrapper would wait forever
    // for a second completion that never comes.
    let resolveLookup!: (value: { tasks: Array<{ id: string }>; total: number }) => void;
    const lookupGate = new Promise<{ tasks: Array<{ id: string }>; total: number }>(resolve => {
      resolveLookup = resolve;
    });
    const listTasks = vi.fn(() => lookupGate);

    const loopPromise = runIdleLoopWithDeps({
      listTasks,
      bgStream: bg.stream,
      streamForContinuation: continuation,
    });

    // Wait until the lookup is in flight, then deliver the terminal event.
    await vi.waitFor(() => expect(listTasks).toHaveBeenCalledTimes(1));
    bg.push(completedChunk('task-orphan'));

    // Read the outer stream until the completed chunk is observed: the bg
    // handler enqueues it in the same synchronous pass that records the task
    // as settled, so from here the lookup snapshot is provably stale.
    const ctx = await loopPromise;
    const reader = ctx.combinedStream.getReader();
    const chunks: any[] = [];
    let sawCompleted = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      if (!sawCompleted && value?.type === 'background-task-completed') {
        sawCompleted = true;
        resolveLookup({ tasks: [{ id: 'task-orphan' }], total: 1 });
      }
    }
    expect(sawCompleted).toBe(true);

    // Exactly one continuation for the already-settled task, then the wrapper
    // closes instead of hanging on a phantom running task.
    expect(continuation).toHaveBeenCalledTimes(1);
    const texts = chunks.filter(c => c.type === 'text-delta').map(c => c.payload.text);
    expect(texts).toContain('continuation answer');
  });

  it('adopts nothing when the stream has no thread or resource scope (cross-resource disclosure)', async () => {
    const bg = makeBgStream();
    const continuation = vi.fn(async () => ({
      fullStream: streamOf(textChunks('continuation answer')),
      runId: 'run-2',
    }));

    // An agent-wide lookup ({ agentId } only) would return every resource's
    // running/pending tasks — adopting them lets another resource's task
    // completion drive a continuation on this stream, disclosing its result.
    const listTasks = vi.fn(async () => ({ tasks: [{ id: 'task-other-resource' }], total: 1 }));

    // Memory exists but the caller provided no thread or resource ids.
    const ctx = await runIdleLoop(
      makeAgent(),
      {},
      {
        activeStreams: new Map(),
        bgManager: {
          config: {},
          listTasks,
          stream: (opts?: { onSubscribed?: () => void }) => (opts?.onSubscribed?.(), bg.stream),
        } as any,
      },
      async () => ({ fullStream: streamOf(textChunks('first answer')), runId: 'run-1' }),
      continuation,
      (_first: unknown, loopCtx: any) => loopCtx,
    );

    // Read until the first turn's text arrives; by then the (concurrent)
    // adoption pass has settled, since the first idle evaluation awaits it.
    const reader = ctx.combinedStream.getReader();
    const chunks: any[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      if (value?.type === 'text-delta') break;
    }

    // No authorized scope → no adoption lookup at all, and the wrapper closes
    // after the first turn instead of waiting on another resource's task.
    expect(listTasks).not.toHaveBeenCalled();
    expect(continuation).not.toHaveBeenCalled();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    expect(continuation).not.toHaveBeenCalled();
  });

  it('drops another resource’s live task events on an unscoped stream', async () => {
    const bg = makeBgStream();
    const continuation = vi.fn(async () => ({
      fullStream: streamOf(textChunks('continuation answer')),
      runId: 'run-2',
    }));

    // Keep the first turn open so the wrapper is provably live when the
    // foreign event arrives on the wildcard subscription.
    let releaseFirstTurn!: () => void;
    const firstStream = new ReadableStream<any>({
      start(controller) {
        controller.enqueue({ type: 'text-delta', payload: { text: 'first answer' } });
        releaseFirstTurn = () => {
          controller.enqueue({ type: 'finish', payload: {} });
          controller.close();
        };
      },
    });

    const ctx = await runIdleLoop(
      makeAgent(),
      {},
      {
        activeStreams: new Map(),
        bgManager: {
          config: {},
          listTasks: vi.fn(),
          stream: (opts?: { onSubscribed?: () => void }) => (opts?.onSubscribed?.(), bg.stream),
        } as any,
      },
      async () => ({ fullStream: firstStream, runId: 'run-1' }),
      continuation,
      (_first: unknown, loopCtx: any) => loopCtx,
    );

    // Terminal payloads carry the task result — delivering this would
    // disclose another resource's result on this caller's stream.
    bg.push(completedChunk('task-other-resource'));
    // Let the subscription handler process the event before the turn ends.
    await new Promise(resolve => setImmediate(resolve));
    releaseFirstTurn();

    const chunks = await drain(ctx.combinedStream);
    expect(chunks.filter(c => c?.type === 'background-task-completed')).toEqual([]);
    expect(continuation).not.toHaveBeenCalled();
  });

  it('reads prior tasks and starts the first turn only after the result subscription is in place', async () => {
    const bg = makeBgStream();
    const gate = Promise.withResolvers<void>();
    const listTasks = vi.fn(async () => ({ tasks: [], total: 0 }));
    const firstTurn = vi.fn(async () => ({ fullStream: streamOf(textChunks('first answer')), runId: 'run-1' }));

    const started = runIdleLoopWithDeps({
      listTasks,
      bgStream: bg.stream,
      subscribeGate: gate.promise,
      firstTurn,
      streamForContinuation: vi.fn(),
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(listTasks).not.toHaveBeenCalled();
    expect(firstTurn).not.toHaveBeenCalled();

    gate.resolve();
    const ctx = await started;
    expect(listTasks).toHaveBeenCalledTimes(1);
    expect(firstTurn).toHaveBeenCalledTimes(1);
    await drain(ctx.combinedStream);
  });

  it('continues event-only when the adoption lookup hangs, and ignores a late result', async () => {
    vi.useFakeTimers();
    try {
      const bg = makeBgStream();
      const continuation = vi.fn(async () => ({
        fullStream: streamOf(textChunks('continuation answer')),
        runId: 'run-2',
      }));
      let resolveLookup!: (value: { tasks: Array<{ id: string }>; total: number }) => void;
      const listTasks = vi.fn(
        () =>
          new Promise<{ tasks: Array<{ id: string }>; total: number }>(resolve => {
            resolveLookup = resolve;
          }),
      );

      const ctx = await runIdleLoopWithDeps({ listTasks, bgStream: bg.stream, streamForContinuation: continuation });
      const drainPromise = drain(ctx.combinedStream);

      // The lookup never resolves within the bound: the wrapper must fall
      // back to event-only tracking and close instead of hanging.
      await vi.advanceTimersByTimeAsync(5_001);
      const chunks = await drainPromise;
      const texts = chunks.filter(c => c.type === 'text-delta').map(c => c.payload.text);
      expect(texts).toContain('first answer');

      // A late lookup result must be ignored — no phantom running task, no
      // continuation on an already-closed wrapper.
      resolveLookup({ tasks: [{ id: 'task-late' }], total: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(continuation).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('runIdleLoop settles tracked tasks that finished before its subscription', () => {
  const startedChunk = (taskId: string) => ({
    type: 'background-task-started',
    payload: { taskId, toolCallId: `call-${taskId}`, toolName: 'long-job' },
  });
  const completedTask = (id: string) => ({
    id,
    status: 'completed',
    toolName: 'long-job',
    toolCallId: `call-${id}`,
    agentId: 'idle-agent',
    threadId: 'thread-1',
    resourceId: 'user-1',
    runId: 'run-1',
    result: { done: true },
    completedAt: new Date(),
  });

  it('does not report an inherited task from another thread', async () => {
    const activeStreams = new Map();
    const continuation = vi.fn(async () => ({ fullStream: streamOf(textChunks('reply')), runId: 'run-3' }));
    const first = await runIdleLoopWithDeps({
      activeStreams,
      listTasks: async () => ({ tasks: [], total: 0 }),
      bgStream: makeBgStream().stream,
      firstTurn: async () => ({
        fullStream: streamOf([startedChunk('task-foreign'), ...textChunks('dispatched')]),
        runId: 'run-1',
      }),
      streamForContinuation: continuation,
    });
    const firstDrain = drain(first.combinedStream);
    await new Promise(resolve => setTimeout(resolve, 0));

    const second = await runIdleLoopWithDeps({
      activeStreams,
      listTasks: async () => ({ tasks: [], total: 0 }),
      getTask: async id => ({ ...completedTask(id), threadId: 'thread-other', result: { secret: true } }),
      maxIdleMs: 60_000,
      bgStream: makeBgStream().stream,
      firstTurn: async () => ({ fullStream: streamOf(textChunks('second answer')), runId: 'run-2' }),
      streamForContinuation: continuation,
    });
    const chunks = await drain(second.combinedStream);
    await firstDrain;

    expect(chunks.filter(c => c.type === 'background-task-completed')).toHaveLength(0);
    expect(continuation).not.toHaveBeenCalled();
  });

  it('does not report a scoped task to an unscoped wrapper that reuses its run id', async () => {
    const activeStreams = new Map();
    const continuation = vi.fn(async () => ({ fullStream: streamOf(textChunks('reply')), runId: 'run-3' }));
    const first = await runIdleLoopWithDeps({
      activeStreams,
      listTasks: async () => ({ tasks: [], total: 0 }),
      bgStream: makeBgStream().stream,
      firstTurn: async () => ({
        fullStream: streamOf([startedChunk('task-scoped'), ...textChunks('dispatched')]),
        runId: 'shared-run',
      }),
      streamForContinuation: continuation,
    });
    const firstDrain = drain(first.combinedStream);
    await new Promise(resolve => setTimeout(resolve, 0));

    const second = await runIdleLoopWithDeps({
      activeStreams,
      streamOptions: { runId: 'shared-run' },
      listTasks: async () => ({ tasks: [], total: 0 }),
      getTask: async id => ({ ...completedTask(id), result: { secret: true } }),
      maxIdleMs: 60_000,
      bgStream: makeBgStream().stream,
      firstTurn: async () => ({ fullStream: streamOf(textChunks('second answer')), runId: 'shared-run' }),
      streamForContinuation: continuation,
    });
    const chunks = await drain(second.combinedStream);
    await firstDrain;

    expect(chunks.filter(c => c.type === 'background-task-completed')).toHaveLength(0);
    expect(continuation).not.toHaveBeenCalled();
  });

  it('reports a task inherited from a replaced wrapper that finished before the new subscription', async () => {
    const activeStreams = new Map();
    const continuation = vi.fn(async () => ({
      fullStream: streamOf(textChunks('continuation answer')),
      runId: 'run-3',
    }));

    // The first wrapper starts a task and is then replaced while it runs.
    const firstBg = makeBgStream();
    const first = await runIdleLoopWithDeps({
      activeStreams,
      listTasks: async () => ({ tasks: [], total: 0 }),
      bgStream: firstBg.stream,
      firstTurn: async () => ({
        fullStream: streamOf([startedChunk('task-inherited'), ...textChunks('dispatched')]),
        runId: 'run-1',
      }),
      streamForContinuation: continuation,
    });
    const firstDrain = drain(first.combinedStream);
    await vi.waitFor(() => expect(activeStreams.size).toBeGreaterThan(0));
    await new Promise(resolve => setTimeout(resolve, 0));

    // The task finished before the new wrapper subscribed: no live event will
    // ever reach it, and it is no longer running, so adoption cannot find it.
    const getTask = vi.fn(async (id: string) => completedTask(id));
    const second = await runIdleLoopWithDeps({
      activeStreams,
      listTasks: async () => ({ tasks: [], total: 0 }),
      getTask,
      maxIdleMs: 60_000,
      bgStream: makeBgStream().stream,
      firstTurn: async () => ({ fullStream: streamOf(textChunks('second answer')), runId: 'run-2' }),
      streamForContinuation: continuation,
    });
    const chunks = await drain(second.combinedStream);
    await firstDrain;

    expect(getTask).toHaveBeenCalledWith('task-inherited');
    expect(chunks.filter(c => c.type === 'background-task-completed')).toHaveLength(1);
    expect(continuation).toHaveBeenCalledTimes(1);
    const texts = chunks.filter(c => c.type === 'text-delta').map(c => c.payload.text);
    expect(texts).toEqual(['second answer', 'continuation answer']);
  });

  it('rechecks tracked tasks when the subscription arrives after the readiness bound', async () => {
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<void>();
      const continuation = vi.fn(async () => ({
        fullStream: streamOf(textChunks('continuation answer')),
        runId: 'run-2',
      }));
      const getTask = vi.fn(async (id: string) => completedTask(id));

      const ctxPromise = runIdleLoopWithDeps({
        listTasks: async () => ({ tasks: [], total: 0 }),
        getTask,
        maxIdleMs: 60_000,
        subscribeGate: gate.promise,
        bgStream: makeBgStream().stream,
        firstTurn: async () => ({
          fullStream: streamOf([startedChunk('task-late'), ...textChunks('dispatched')]),
          runId: 'run-1',
        }),
        streamForContinuation: continuation,
      });

      // The first turn starts past the bound and dispatches a task, which
      // finishes before the subscription is finally in place.
      await vi.advanceTimersByTimeAsync(5_001);
      const ctx = await ctxPromise;
      const drainPromise = drain(ctx.combinedStream);
      expect(continuation).not.toHaveBeenCalled();
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);

      const chunks = await drainPromise;
      expect(getTask).toHaveBeenCalledWith('task-late');
      expect(continuation).toHaveBeenCalledTimes(1);
      expect(chunks.filter(c => c.type === 'background-task-completed')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it('rechecks tasks adopted by a lookup that started before a late subscription', async () => {
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<void>();
      const lookup = Promise.withResolvers<{ tasks: Array<{ id: string }>; total: number }>();
      const continuation = vi.fn(async () => ({
        fullStream: streamOf(textChunks('continuation answer')),
        runId: 'run-2',
      }));
      const listTasks = vi.fn(() => lookup.promise);
      const getTask = vi.fn(async (id: string) => completedTask(id));

      const ctxPromise = runIdleLoopWithDeps({
        listTasks,
        getTask,
        maxIdleMs: 60_000,
        subscribeGate: gate.promise,
        bgStream: makeBgStream().stream,
        streamForContinuation: continuation,
      });
      // Past the bound the lookup starts and sees a running task; the task
      // finishes and the subscription connects before the lookup returns.
      await vi.advanceTimersByTimeAsync(5_001);
      const ctx = await ctxPromise;
      const drainPromise = drain(ctx.combinedStream);
      expect(listTasks).toHaveBeenCalledTimes(1);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      lookup.resolve({ tasks: [{ id: 'task-adopted' }], total: 1 });
      await vi.advanceTimersByTimeAsync(0);

      const chunks = await drainPromise;
      expect(getTask).toHaveBeenCalledWith('task-adopted');
      expect(continuation).toHaveBeenCalledTimes(1);
      expect(chunks.filter(c => c.type === 'background-task-completed')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it('still reports a task that suspends, resumes and then completes', async () => {
    const bg = makeBgStream();
    const continuation = vi.fn(async () => ({ fullStream: streamOf(textChunks('reply')), runId: 'run-n' }));
    const listTasks = vi.fn(async () => ({ tasks: [{ id: 'task-s' }, { id: 'task-other' }], total: 2 }));
    const ctx = await runIdleLoopWithDeps({ listTasks, bgStream: bg.stream, streamForContinuation: continuation });
    const drainPromise = drain(ctx.combinedStream);
    await vi.waitFor(() => expect(listTasks).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 10));

    const base = { toolCallId: 'call-task-s', toolName: 'long-job' };
    bg.push({ type: 'background-task-suspended', payload: { taskId: 'task-s', ...base, suspendPayload: {} } });
    bg.push({ type: 'background-task-resumed', payload: { taskId: 'task-s', ...base } });
    bg.push(completedChunk('task-s'));
    bg.push(completedChunk('task-other'));

    const chunks = await drainPromise;
    const completed = chunks.filter(c => c.type === 'background-task-completed').map(c => c.payload.taskId);
    expect(completed).toEqual(['task-s', 'task-other']);
  });

  it('reports a tracked task that suspended before the subscription, with its suspend payload', async () => {
    const activeStreams = new Map();
    const continuation = vi.fn(async () => ({ fullStream: streamOf(textChunks('parked')), runId: 'run-3' }));
    const first = await runIdleLoopWithDeps({
      activeStreams,
      listTasks: async () => ({ tasks: [], total: 0 }),
      bgStream: makeBgStream().stream,
      firstTurn: async () => ({
        fullStream: streamOf([startedChunk('task-parked'), ...textChunks('dispatched')]),
        runId: 'run-1',
      }),
      streamForContinuation: continuation,
    });
    const firstDrain = drain(first.combinedStream);
    await new Promise(resolve => setTimeout(resolve, 0));

    const second = await runIdleLoopWithDeps({
      activeStreams,
      listTasks: async () => ({ tasks: [], total: 0 }),
      getTask: async id => ({
        ...completedTask(id),
        status: 'suspended',
        suspendPayload: { ask: 'later' },
        suspendedAt: new Date('2026-01-01T00:00:00Z'),
        args: { topic: 'later' },
      }),
      maxIdleMs: 60_000,
      bgStream: makeBgStream().stream,
      firstTurn: async () => ({ fullStream: streamOf(textChunks('second answer')), runId: 'run-2' }),
      streamForContinuation: continuation,
    });
    const chunks = await drain(second.combinedStream);
    await firstDrain;

    const suspended = chunks.filter(c => c.type === 'background-task-suspended');
    expect(suspended).toHaveLength(1);
    expect(suspended[0].payload).toMatchObject({
      taskId: 'task-parked',
      suspendPayload: { ask: 'later' },
      suspendedAt: new Date('2026-01-01T00:00:00Z'),
      args: { topic: 'later' },
    });
    expect(buildContinuationDirective(suspended)).toContain('are suspended');
    expect(continuation).toHaveBeenCalledTimes(1);
  });

  it('does not report a suspension read from storage after the task resumed', async () => {
    const activeStreams = new Map();
    const continuation = vi.fn(async () => ({ fullStream: streamOf(textChunks('done')), runId: 'run-3' }));
    const first = await runIdleLoopWithDeps({
      activeStreams,
      listTasks: async () => ({ tasks: [], total: 0 }),
      bgStream: makeBgStream().stream,
      firstTurn: async () => ({
        fullStream: streamOf([startedChunk('task-parked'), ...textChunks('dispatched')]),
        runId: 'run-1',
      }),
      streamForContinuation: continuation,
    });
    const firstDrain = drain(first.combinedStream);
    await new Promise(resolve => setTimeout(resolve, 0));

    const read = Promise.withResolvers<Record<string, unknown> | null>();
    const getTask = vi.fn((_id: string) => read.promise);
    const bg = makeBgStream();
    const second = await runIdleLoopWithDeps({
      activeStreams,
      listTasks: async () => ({ tasks: [], total: 0 }),
      getTask,
      maxIdleMs: 60_000,
      bgStream: bg.stream,
      firstTurn: async () => ({ fullStream: streamOf(textChunks('second answer')), runId: 'run-2' }),
      streamForContinuation: continuation,
    });
    const drainPromise = drain(second.combinedStream);
    await vi.waitFor(() => expect(getTask).toHaveBeenCalledWith('task-parked'));

    // The task resumes while the read is pending; the read returns the
    // suspension the resume already ended.
    const base = { toolCallId: 'call-task-parked', toolName: 'long-job' };
    bg.push({ type: 'background-task-resumed', payload: { taskId: 'task-parked', ...base } });
    await new Promise(resolve => setTimeout(resolve, 0));
    read.resolve({ ...completedTask('task-parked'), status: 'suspended', suspendedAt: new Date(), suspendPayload: {} });
    await new Promise(resolve => setTimeout(resolve, 0));
    bg.push(completedChunk('task-parked'));

    const chunks = await drainPromise;
    await firstDrain;
    expect(chunks.filter(c => c.type === 'background-task-suspended')).toHaveLength(0);
    expect(chunks.filter(c => c.type === 'background-task-completed')).toHaveLength(1);
    expect(continuation).toHaveBeenCalledTimes(1);
  });

  it('rechecks a task whose start is reported after a late subscription connected', async () => {
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<void>();
      const firstTurnStream = makeBgStream();
      const continuation = vi.fn(async () => ({ fullStream: streamOf(textChunks('late reply')), runId: 'run-2' }));
      const getTask = vi.fn(async (id: string) => completedTask(id));
      const ctxPromise = runIdleLoopWithDeps({
        listTasks: async () => ({ tasks: [], total: 0 }),
        getTask,
        maxIdleMs: 60_000,
        subscribeGate: gate.promise,
        bgStream: makeBgStream().stream,
        firstTurn: async () => ({ fullStream: firstTurnStream.stream, runId: 'run-1' }),
        streamForContinuation: continuation,
      });
      await vi.advanceTimersByTimeAsync(5_001);
      const ctx = await ctxPromise;
      const drainPromise = drain(ctx.combinedStream);
      // The subscription connects, then the start of a task that already
      // finished reaches the wrapper.
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      firstTurnStream.push(startedChunk('task-late-start'));
      for (const chunk of textChunks('dispatched')) firstTurnStream.push(chunk);
      firstTurnStream.close();
      await vi.advanceTimersByTimeAsync(0);

      const chunks = await drainPromise;
      expect(getTask).toHaveBeenCalledWith('task-late-start');
      expect(continuation).toHaveBeenCalledTimes(1);
      expect(chunks.filter(c => c.type === 'background-task-completed')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
