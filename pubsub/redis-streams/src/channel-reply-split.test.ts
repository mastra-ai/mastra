import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createClient } from 'redis';
import type { RedisClientType } from 'redis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  killProcess,
  makeStorageDir,
  PACKAGE_DIR,
  REDIS_URL,
  spawnFixture,
  waitForLine,
} from '../test-fixtures/harness';
import type { ManagedProcess } from '../test-fixtures/harness';

const ENTRY = resolve(PACKAGE_DIR, 'test-fixtures/channel-reply-split.entry.ts');
const texts = ['reply 0', 'reply 1', 'reply 2'];

type Message = { role: string; pid: number; streamed: boolean; text: string; deleted: boolean; edits: number };

// COR-1720: in a Slack reply-mode run the model step and its `reply_in_thread`
// tool steps can run on different processes, as during a deploy. Every
// process posts to one Slack thread, kept in Redis.
describe('Slack reply tool across processes', () => {
  let redis: RedisClientType;
  let processes: ManagedProcess[] = [];
  let storage: Awaited<ReturnType<typeof makeStorageDir>>;
  let env: Record<string, string>;

  beforeAll(async () => {
    redis = createClient({ url: REDIS_URL });
    await redis.connect();
  });
  afterAll(() => redis.quit());
  afterEach(async () => {
    await Promise.all(processes.splice(0).map(p => killProcess(p)));
    await storage?.cleanup();
  });

  const spawn = (role: string, label: string, extra: Record<string, string> = {}) => {
    const proc = spawnFixture({ entry: ENTRY, label, env: { ...env, ...extra, ROLE: role } });
    processes.push(proc);
    return proc;
  };

  /**
   * Runs the agent from `api`. With `workers`, api hands the tool steps to them mid model step,
   * or, with `apiRunsSteps: false`, leaves every step to them.
   */
  async function run({
    workers = [] as Record<string, string>[],
    shared = {} as Record<string, string>,
    // A worker started once the first one dies, to pick up its unsaved step.
    replace = false,
    apiRunsSteps = true,
  } = {}) {
    storage = await makeStorageDir('mastra-reply-split-');
    env = { REDIS_URL, KEY_PREFIX: `reply-split-${randomUUID()}`, STORAGE_URL: storage.storageUrl, ...shared };
    const handOff = apiRunsSteps && workers.length > 0;
    // Up before the run starts, to take its first step.
    const early = apiRunsSteps ? [] : workers.map((extra, i) => spawn('worker', `worker-${i}`, extra));
    for (const proc of early) await waitForLine(proc, 'worker-ready');
    const host = spawn('api', 'api', { HANDOFF: handOff ? '1' : '0', API_RUNS_STEPS: apiRunsSteps ? '1' : '0' });
    const started = handOff
      ? await (async () => {
          // Started after api's model step opened, so they can't take it.
          await waitForLine(host, 'model-entered');
          const procs = workers.map((extra, i) => spawn('worker', `worker-${i}`, extra));
          for (const proc of procs) await waitForLine(proc, 'worker-ready');
          await redis.set(`${env.KEY_PREFIX}:go`, '1');
          return procs;
        })()
      : early;
    if (replace) {
      await waitForLine(started[0]!, 'crashing-after-post', 60_000);
      started.push(spawn('worker', 'replacement'));
    }
    await waitForLine(host, 'results:', 60_000);

    const key = `${env.KEY_PREFIX}:slack`;
    const [list, bodies, deleted, edits] = await Promise.all([
      redis.lRange(key, 0, -1),
      redis.hGetAll(`${key}:text`),
      redis.sMembers(`${key}:deleted`),
      redis.hGetAll(`${key}:edits`),
    ]);
    const thread: Message[] = list.map(entry => {
      const { id, ...rest } = JSON.parse(entry);
      return { ...rest, text: bodies[id], deleted: deleted.includes(id), edits: Number(edits[id] ?? 0) };
    });
    const modelPids = [...host.stdout.matchAll(/model-step:(.*)/g)].map(m => JSON.parse(m[1]!).pid);
    // tsx runs the fixture in a child process; each fixture reports its own pid.
    const pidOf = (proc: ManagedProcess) => Number(proc.stdout.match(/worker-ready:(\d+)/)![1]);
    return {
      thread,
      workerPids: started.map(pidOf),
      visible: thread.filter(m => !m.deleted),
      modelPids,
      api: host,
      workers: started,
      results: JSON.parse(host.stdout.match(/results:(.*)/)![1]!) as Array<{ type: string; result?: unknown }>,
    };
  }

  const sorted = (messages: Message[]) => messages.map(m => m.text).sort();

  it('finishes each streamed reply in place when one process runs every step', async () => {
    const { thread, results } = await run();

    expect(results.map(r => r.result)).toEqual(texts.map(() => ({ posted: true })));
    expect(sorted(thread)).toEqual(texts);
    expect(thread.every(m => m.role === 'api' && m.streamed && !m.deleted && m.edits === 0)).toBe(true);
  });

  // COR-1738: the process that runs the tool step can't reach the model step's streamed post, so it
  // used to post each reply again. The model step now ends its post and saves its message id, and
  // the tool step adopts it by id.
  for (const rep of [1, 2, 3]) {
    it(`posts each reply once, from the process that streamed it, when another runs the tool step (rep ${rep})`, async () => {
      const { thread, modelPids, workerPids, results } = await run({ workers: [{}] });

      expect(results.map(r => r.result)).toEqual(texts.map(() => ({ posted: true })));
      expect(modelPids).toHaveLength(1);
      expect(modelPids[0]).not.toBe(workerPids[0]);
      expect(sorted(thread)).toEqual(texts);
      expect(thread.every(m => m.pid === modelPids[0] && m.streamed && !m.deleted && m.edits === 0)).toBe(true);
    });
  }

  // Without the agent-registered tool the worker can't rebuild the processor's (COR-1688).
  it('fails every reply on the other process when only reply mode offers the tool', async () => {
    const { visible, results } = await run({ workers: [{}], shared: { NO_AGENT_TOOL: '1' } });

    expect(results.map(r => r.type)).toEqual(texts.map(() => 'tool-error'));
    expect(visible).toEqual([]);
  });

  // Each process, and each tool step that rebuilds the tools on a cold one, used to carry
  // its own "linked" flag, so a new thread got the session link under several replies.
  const linked = (messages: Message[]) => messages.filter(m => m.text.includes('https://example.test/session'));

  it('puts the session link of a new thread on one reply when the tool steps run on two other processes', async () => {
    const { thread, visible, results } = await run({ workers: [{}, {}], shared: { LINK: '1' } });

    expect(results.map(r => r.result)).toEqual(texts.map(() => ({ posted: true })));
    expect(thread).toEqual(visible);
    expect(visible.every(m => m.role === 'api' && m.streamed)).toBe(true);
    // The tool step on another process adds the link to the streamed message by id, editing only that one.
    expect(linked(visible)).toEqual([expect.objectContaining({ edits: 1 })]);
    expect(visible.map(m => m.edits).sort()).toEqual([0, 0, 1]);
  });

  // The worker's request context is rebuilt from the run's snapshot, which must still mark the thread as new.
  it('puts the session link of a new thread on one reply when a worker that did not start the run streams them', async () => {
    const { visible, workerPids, results } = await run({
      workers: [{}],
      shared: { LINK: '1' },
      apiRunsSteps: false,
    });

    expect(results.map(r => r.result)).toEqual(texts.map(() => ({ posted: true })));
    expect(visible.every(m => m.pid === workerPids[0] && m.streamed)).toBe(true);
    expect(visible).toHaveLength(texts.length);
    expect(linked(visible)).toEqual([expect.objectContaining({ edits: 1 })]);
    expect(visible.map(m => m.edits).sort()).toEqual([0, 0, 1]);
  });

  // A tool step can run again after its post went out: the claim recorded before posting makes the
  // retry, on another worker, post nothing. Streaming is off, so the tool step posts the reply whole.
  it('posts a reply once when the worker that posted it dies before the tool step is saved', async () => {
    const { visible, workers, results } = await run({
      workers: [{ CRASH_AFTER_POST: '1' }],
      shared: { CALLS: '1', STREAMING: '0' },
      replace: true,
    });

    expect(workers[0]!.stdout).toContain('crashing-after-post');
    expect(results.map(r => r.result)).toEqual([{ posted: true }]);
    expect(visible.map(m => ({ text: m.text, streamed: m.streamed }))).toEqual([{ text: 'reply 0', streamed: false }]);
  });

  // Known limit, accepted: the worker dies once Slack has the streamed post and before its message id
  // is saved, so nothing can find that post again. The model step runs again on another worker and
  // streams the reply a second time.
  it.fails('posts a reply once when the worker that streamed it dies before its model step is saved', async () => {
    const { visible, workers, results } = await run({
      workers: [{ CRASH_AFTER_POST: '1' }],
      shared: { CALLS: '1' },
      replace: true,
      apiRunsSteps: false,
    });

    expect(workers[0]!.stdout).toContain('crashing-after-post');
    expect(results.map(r => r.result)).toEqual([{ posted: true }]);
    expect(visible.map(m => m.text)).toEqual(['reply 0']);
  });
});
