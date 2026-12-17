import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { projectId, startTestPlatform } from '../test-server.js';
import type { CodingEvent, CodingRun } from './run-bridge.js';
import { CodingSession } from './session.js';
import type { CodingSessionOptions } from './session.js';

let server: Awaited<ReturnType<typeof startTestPlatform>>;
let apiUrl: string;
const gatewayKey = 'msk_live_session_5b4a39281706f5e4d3c2b1a09f8e7d6c';
const gitToken = 'ghs_session_0123456789abcdefghijklmnopqrstuv';

beforeAll(async () => {
  server = await startTestPlatform();
  apiUrl = process.env.MASTRA_WORKSPACE_PROXY_URL!;
  server.sandboxes.createRepo('demo', {
    'README.md': '# Demo\n',
    'src/sum.ts': 'export const sum = (a, b) => a - b;\n',
  });
  server.sandboxes.createRepo('private', { 'README.md': '# Private\n' }, { token: gitToken });
});

afterEach(() => {
  Object.assign(server.sandboxes.state, {
    scenario: 'happy',
    runnerWithoutApprovalsFile: false,
    npmFails: false,
    failNextExec: undefined,
    failKill: false,
  });
});

const session = (options: Partial<CodingSessionOptions> = {}) =>
  new CodingSession({
    project: server.platform.getProject(projectId),
    environmentId: 'env-production',
    gateway: { url: `${apiUrl}/gateway`, apiKey: gatewayKey, model: 'openai/gpt-5-mini' },
    pollMs: 25,
    ...options,
  });

async function collect(run: CodingRun, onEvent?: (event: CodingEvent) => void | Promise<void>) {
  const events: CodingEvent[] = [];
  for await (const event of run) {
    events.push(event);
    await onEvent?.(event);
  }
  await run.ended;
  return events;
}

const text = (events: CodingEvent[]) => events.map(event => (event.type === 'text' ? event.delta : '')).join('');

/** Every file under `dir`, recursively. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

const execsFor = (sandboxId: string) => server.sandboxes.state.execs.filter(exec => exec.sandboxId === sandboxId);

// Each test starts real processes (sandbox setup, git, the runner); under a loaded full run the
// first setup alone has taken over 3s, so 5s left no headroom.
describe('coding session', { timeout: 30_000 }, () => {
  it('creates one sandbox, installs Mastra Code once, and reuses both', async () => {
    const coding = session();
    const creates = server.sandboxes.state.creates.length;
    const first = await coding.ensure();
    const second = await coding.ensure();

    expect(server.sandboxes.state.creates.length).toBe(creates + 1);
    expect(server.sandboxes.state.creates.at(-1)).toMatchObject({ environmentId: 'env-production' });
    expect(second.sandboxId).toBe(first.sandboxId);
    expect(first.runner).toEqual({ version: '0.53.0', approvals: true, installed: true });
    expect(second.runner.installed).toBe(false);
    const home = server.sandboxes.home(first.sandboxId)!;
    expect(first.home).toBe(home);
    expect(readFileSync(join(home, '.fixture-npm.log'), 'utf8')).toBe(
      `install -g --prefix ${home}/.mastra-workstation mastracode@latest\n`,
    );
  });

  it('gives every session its own recovery key, so no sandbox starts from another’s files', async () => {
    const before = server.sandboxes.state.creates.length;
    await session().ensure();
    await session().ensure();
    const [a, b] = server.sandboxes.state.creates.slice(before);
    expect(a!.id).toEqual(expect.any(String));
    expect(a!.id).not.toBe(b!.id);
  });

  it('reconnects a later session to the saved sandbox, and replaces one that is gone', async () => {
    let saved: string | undefined;
    const sandboxStore = { load: () => saved, save: (id: string) => void (saved = id) };
    const first = await session({ sandboxStore }).ensure();
    expect(saved).toBe(first.sandboxId);

    const creates = server.sandboxes.state.creates.length;
    const later = await session({ sandboxStore }).ensure();
    expect(later.sandboxId).toBe(first.sandboxId);
    expect(later.runner.installed).toBe(false);
    expect(server.sandboxes.state.creates.length).toBe(creates);

    server.sandboxes.destroy(first.sandboxId);
    const replaced = await session({ sandboxStore }).ensure();
    expect(replaced.sandboxId).not.toBe(first.sandboxId);
    expect(replaced.runner.installed).toBe(true);
    expect(saved).toBe(replaced.sandboxId);
  });

  it('concurrent first uses share one sandbox', async () => {
    const coding = session();
    const creates = server.sandboxes.state.creates.length;
    const [a, b] = await Promise.all([coding.ensure(), coding.ensure()]);
    expect(a.sandboxId).toBe(b.sandboxId);
    expect(server.sandboxes.state.creates.length).toBe(creates + 1);
  });

  it('reports a failed install as a setup error with npm’s reason', async () => {
    server.sandboxes.state.npmFails = true;
    await expect(session().ensure()).rejects.toMatchObject({
      code: 'runner_install_failed',
      message: expect.stringContaining('npm error 404 Not Found'),
    });
  });

  it('clones a repository, runs Mastra Code in it on the Gateway model, and fetches on reuse', async () => {
    const coding = session();
    const repo = await coding.prepareRepo({ url: `${apiUrl}/git/demo` });
    expect(repo).toMatchObject({ status: 'ready', cloned: true });
    if (repo.status !== 'ready') return;
    expect(repo.path).toBe(`${coding.sandbox!.home}/workspace/demo`);
    expect(readFileSync(join(repo.path, 'src/sum.ts'), 'utf8')).toContain('a - b');

    const events = await collect(await coding.start({ prompt: 'Fix sum', cwd: repo.path }));
    expect(text(events)).toMatch(/^Working on: Fix sum \[mastra\/openai\/gpt-5-mini in .*\/workspace\/demo\]/);
    expect(events.at(-1)).toEqual({ type: 'ended', reason: 'exited', exitCode: 0 });
    expect(coding.activeRun).toBeUndefined();

    expect(await coding.prepareRepo({ url: `${apiUrl}/git/demo` })).toMatchObject({ status: 'ready', cloned: false });
  });

  it('clones a private repository with a token that never lands in the clone or a command', async () => {
    const coding = session();
    expect(await coding.prepareRepo({ url: `${apiUrl}/git/private` })).toMatchObject({
      status: 'unavailable',
      reason: 'auth',
    });

    const repo = await coding.prepareRepo({ url: `${apiUrl}/git/private`, gitToken });
    expect(repo).toMatchObject({ status: 'ready', cloned: true });
    if (repo.status !== 'ready') return;
    // The token was used: fetching again still authenticates through the helper.
    expect(await coding.prepareRepo({ url: `${apiUrl}/git/private`, gitToken })).toMatchObject({ status: 'ready' });

    const home = coding.sandbox!.home;
    for (const file of files(home)) expect(readFileSync(file, 'latin1'), file).not.toContain(gitToken);
    const execs = execsFor(coding.sandbox!.sandboxId);
    expect(execs.some(exec => exec.env.GIT_TOKEN === gitToken)).toBe(true);
    for (const exec of execs) expect(exec.command).not.toContain(gitToken);
  });

  it('clones a repository whose name is only dots into its own directory', async () => {
    server.sandboxes.createRepo('..git', { 'README.md': '# Dots\n' });
    const coding = session();
    const repo = await coding.prepareRepo({ url: `${apiUrl}/git/..git` });
    if (repo.status !== 'ready') throw new Error(repo.message);
    expect(repo.path).toBe(join(coding.sandbox!.home, 'workspace/repo'));
    expect(readFileSync(join(repo.path, 'README.md'), 'utf8')).toBe('# Dots\n');
  });

  it('treats unreachable repositories as states, not errors', async () => {
    const coding = session();
    await expect(coding.prepareRepo({ url: `${apiUrl}/git/missing` })).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'not_found',
    });
    await expect(coding.prepareRepo({ url: 'git@github.com:acme/app.git' })).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'invalid',
    });
    await expect(coding.prepareRepo({ url: `https://x:${gitToken}@github.com/acme/app` })).resolves.toEqual({
      status: 'unavailable',
      reason: 'invalid',
      message: 'Pass the token separately; credentials in the repository URL would be stored in the clone.',
    });
    // Plain HTTP only reaches this machine; a token is never sent over it elsewhere.
    await expect(coding.prepareRepo({ url: 'http://example.com/acme/app.git', gitToken })).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'invalid',
    });
  });

  it('injects credentials only into the run’s environment and leaves none behind', async () => {
    const coding = session();
    const repo = await coding.prepareRepo({ url: `${apiUrl}/git/demo` });
    if (repo.status !== 'ready') throw new Error(repo.message);
    server.sandboxes.state.scenario = 'leak';
    const run = await coding.start({ prompt: 'print your env', cwd: repo.path, gitToken });
    const events = await collect(run);

    // The agent printed both; the runner had them, and nothing it yielded carries them.
    const output = events.map(event => (event.type === 'tool_output' ? event.output : '')).join('');
    expect(output).toContain('MASTRA_GATEWAY_API_KEY=[redacted]\nGIT_TOKEN=[redacted]\n');
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(gatewayKey);
    expect(serialized).not.toContain(gitToken);

    const execs = execsFor(coding.sandbox!.sandboxId);
    const launch = execs.find(exec => exec.env.WORKSTATION_PROMPT === 'print your env')!;
    expect(launch.env).toMatchObject({
      MASTRA_GATEWAY_API_KEY: gatewayKey,
      GIT_TOKEN: gitToken,
      MASTRA_GATEWAY_URL: `${apiUrl}/gateway`,
      MASTRA_GATEWAY_VERSION: 'v2',
    });
    for (const exec of execs) {
      expect(exec.command).not.toContain(gatewayKey);
      expect(exec.command).not.toContain(gitToken);
    }
    // The run's directory held what the agent printed; it went with the run.
    const home = coding.sandbox!.home;
    expect(existsSync(join(home, '.mastra-workstation/runs', run.runId))).toBe(false);
    for (const file of files(home)) {
      const content = readFileSync(file, 'latin1');
      expect(content, file).not.toContain(gatewayKey);
      expect(content, file).not.toContain(gitToken);
    }
  });

  it('parks each tool until it is answered', async () => {
    const coding = session();
    const repo = await coding.prepareRepo({ url: `${apiUrl}/git/demo` });
    if (repo.status !== 'ready') throw new Error(repo.message);
    server.sandboxes.state.scenario = 'approval';
    const run = await coding.start({ prompt: 'write the fix', cwd: repo.path });
    const events = await collect(run, async event => {
      if (event.type !== 'approval') return;
      expect(existsSync(join(repo.path, 'fix.txt'))).toBe(false);
      await run.respondApproval(event.toolCallId, true);
    });
    expect(events.map(event => event.type)).toContain('tool_end');
    expect(readFileSync(join(repo.path, 'fix.txt'), 'utf8')).toBe('fixed\n');
  });

  it('refuses to run unasked on a runner that can’t ask, and runs autonomously when told to', async () => {
    server.sandboxes.state.runnerWithoutApprovalsFile = true;
    const coding = session();
    const repo = await coding.prepareRepo({ url: `${apiUrl}/git/demo` });
    if (repo.status !== 'ready') throw new Error(repo.message);
    expect(coding.sandbox!.runner.approvals).toBe(false);

    await expect(coding.start({ prompt: 'write the fix', cwd: repo.path })).rejects.toMatchObject({
      code: 'approvals_unsupported',
      message: expect.stringContaining("Mastra Code 0.53.0 in this sandbox can't ask before each tool."),
    });
    expect(coding.activeRun).toBeUndefined();

    server.sandboxes.state.scenario = 'approval';
    const events = await collect(await coding.start({ prompt: 'write the fix', cwd: repo.path, autonomous: true }));
    expect(events.some(event => event.type === 'approval')).toBe(false);
    expect(readFileSync(join(repo.path, 'fix.txt'), 'utf8')).toBe('fixed\n');
  });

  it('stops a run and everything it started, one run at a time', async () => {
    const coding = session();
    const repo = await coding.prepareRepo({ url: `${apiUrl}/git/demo` });
    if (repo.status !== 'ready') throw new Error(repo.message);
    server.sandboxes.state.scenario = 'hang';
    const run = await coding.start({ prompt: 'think forever', cwd: repo.path });
    const iterator = run[Symbol.asyncIterator]();
    while ((await iterator.next()).value?.type !== 'text');
    await expect(coding.start({ prompt: 'again', cwd: repo.path })).rejects.toMatchObject({ code: 'run_active' });

    const childPid = Number(readFileSync(join(repo.path, 'child.pid'), 'utf8'));
    await coding.stop();
    expect(await run.ended).toEqual({ type: 'ended', reason: 'stopped', exitCode: null });
    expect(() => process.kill(childPid, 0)).toThrow();
    expect(coding.activeRun).toBeUndefined();
    expect(existsSync(join(coding.sandbox!.home, '.mastra-workstation/runs', run.runId))).toBe(false);
  });

  it('launches one run when two starts race', async () => {
    const coding = session();
    const repo = await coding.prepareRepo({ url: `${apiUrl}/git/demo` });
    if (repo.status !== 'ready') throw new Error(repo.message);
    server.sandboxes.state.scenario = 'hang';

    const [first, second] = await Promise.allSettled([
      coding.start({ prompt: 'one', cwd: repo.path }),
      coding.start({ prompt: 'two', cwd: repo.path }),
    ]);
    expect(first.status).toBe('fulfilled');
    expect(second).toMatchObject({ status: 'rejected', reason: { code: 'run_active' } });
    expect(readdirSync(join(coding.sandbox!.home, '.mastra-workstation/runs'))).toHaveLength(1);
    await coding.stop();
  });

  it('finds a run an earlier session left running, refuses to start beside it, and stops it on request', async () => {
    let saved: string | undefined;
    const sandboxStore = { load: () => saved, save: (id: string) => void (saved = id) };
    const earlier = session({ sandboxStore });
    const repo = await earlier.prepareRepo({ url: `${apiUrl}/git/demo` });
    if (repo.status !== 'ready') throw new Error(repo.message);
    server.sandboxes.state.scenario = 'hang';
    const left = await earlier.start({ prompt: 'think forever', cwd: repo.path, autonomous: true });
    const iterator = left[Symbol.asyncIterator]();
    while ((await iterator.next()).value?.type !== 'text');
    const childPid = Number(readFileSync(join(repo.path, 'child.pid'), 'utf8'));
    // The app closed with a stop that didn't take.
    left.detach();

    const later = session({ sandboxStore });
    await expect(later.start({ prompt: 'again', cwd: repo.path, autonomous: true })).rejects.toMatchObject({
      code: 'run_active',
      message: expect.stringMatching(/still running in this sandbox \(process \d+\)/),
    });
    expect(process.kill(childPid, 0)).toBe(true);

    const { stopped, live } = await later.stopLeftovers();
    expect(stopped).toHaveLength(1);
    expect(live).toEqual([]);
    expect(() => process.kill(childPid, 0)).toThrow();
    expect(readdirSync(join(later.sandbox!.home, '.mastra-workstation/runs'))).toEqual([]);

    server.sandboxes.state.scenario = 'happy';
    const run = await later.start({ prompt: 'now', cwd: repo.path, autonomous: true });
    expect((await collect(run)).at(-1)).toMatchObject({ reason: 'exited', exitCode: 0 });
  });

  it('never signals a process that reused a dead run’s id, and starts beside it', async () => {
    const coding = session();
    const repo = await coding.prepareRepo({ url: `${apiUrl}/git/demo` });
    if (repo.status !== 'ready') throw new Error(repo.message);
    // An unrelated process group, as a restarted sandbox might hand out the old run's id to.
    const stranger = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    try {
      const runs = join(coding.sandbox!.home, '.mastra-workstation/runs');
      mkdirSync(join(runs, 'before-restart'), { recursive: true });
      writeFileSync(join(runs, 'before-restart/pid'), `${stranger.pid}\n`);
      writeFileSync(join(runs, 'before-restart/start'), 'Thu Jan  1 00:00:00 1970\n');

      expect(await coding.stopLeftovers()).toEqual({ stopped: [], live: [] });
      expect(process.kill(stranger.pid!, 0)).toBe(true);
      const run = await coding.start({ prompt: 'hello', cwd: repo.path, autonomous: true });
      expect((await collect(run)).at(-1)).toMatchObject({ reason: 'exited', exitCode: 0 });
      expect(process.kill(stranger.pid!, 0)).toBe(true);
    } finally {
      stranger.kill('SIGKILL');
    }
  });

  it('treats a run recorded before the sandbox restarted as gone, even when its group id is in use', async () => {
    const coding = session();
    const repo = await coding.prepareRepo({ url: `${apiUrl}/git/demo` });
    if (repo.status !== 'ready') throw new Error(repo.message);
    // A group whose first process has exited: only its child is left, in the leader's group.
    const leader = spawn('sh', ['-c', 'sleep 30 > /dev/null 2>&1 & echo "$!"'], { detached: true });
    const [output] = await Promise.all([
      new Promise<string>(resolve => leader.stdout!.once('data', data => resolve(String(data)))),
      new Promise(resolve => leader.once('exit', resolve)),
    ]);
    const group = leader.pid!;
    const child = Number(output.trim());
    try {
      const runs = join(coding.sandbox!.home, '.mastra-workstation/runs');
      mkdirSync(join(runs, 'before-restart'), { recursive: true });
      writeFileSync(join(runs, 'before-restart/pid'), `${group}\n`);
      writeFileSync(join(runs, 'before-restart/boot'), 'an earlier boot\n');

      expect(await coding.stopLeftovers()).toEqual({ stopped: [], live: [] });
      expect(process.kill(child!, 0)).toBe(true);
      const run = await coding.start({ prompt: 'hello', cwd: repo.path, autonomous: true });
      expect((await collect(run)).at(-1)).toMatchObject({ reason: 'exited', exitCode: 0 });
      expect(process.kill(child!, 0)).toBe(true);
    } finally {
      process.kill(child!, 'SIGKILL');
    }
  });

  it("leaves run directories it doesn't own alone: one still launching, one whose output is unread", async () => {
    const coding = session();
    const repo = await coding.prepareRepo({ url: `${apiUrl}/git/demo` });
    if (repo.status !== 'ready') throw new Error(repo.message);
    const runs = join(coding.sandbox!.home, '.mastra-workstation/runs');
    mkdirSync(join(runs, 'launching'), { recursive: true });
    mkdirSync(join(runs, 'unread'), { recursive: true });
    writeFileSync(join(runs, 'unread/pid'), '999999\n');
    writeFileSync(join(runs, 'unread/exit'), '0\n');
    writeFileSync(join(runs, 'unread/events.jsonl'), '{"type":"message_end"}\n');

    const run = await coding.start({ prompt: 'hello', cwd: repo.path, autonomous: true });
    expect((await collect(run)).at(-1)).toMatchObject({ reason: 'exited', exitCode: 0 });
    expect(readdirSync(runs).sort()).toEqual(['launching', 'unread']);
    expect(readFileSync(join(runs, 'unread/events.jsonl'), 'utf8')).toContain('message_end');
  });

  it('reports a sandbox that dies mid-run, then starts over in a new one', async () => {
    const coding = session();
    const repo = await coding.prepareRepo({ url: `${apiUrl}/git/demo` });
    if (repo.status !== 'ready') throw new Error(repo.message);
    const lost = coding.sandbox!.sandboxId;
    server.sandboxes.state.scenario = 'hang';
    const run = await coding.start({ prompt: 'think forever', cwd: repo.path });
    const events = await collect(run, event => {
      if (event.type === 'text') server.sandboxes.destroy(lost);
    });

    expect(events.at(-1)).toMatchObject({ type: 'ended', reason: 'sandbox_lost' });
    expect(coding.sandbox).toBeUndefined();
    const replacement = await coding.ensure();
    expect(replacement.sandboxId).not.toBe(lost);
    expect(replacement.runner.installed).toBe(true);
  });
});
