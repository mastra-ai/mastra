import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitterPubSub } from '@mastra/core/events';
import { createMastraCode } from 'mastracode';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { projectId, secondProjectId, startTestPlatform } from '../test-server.js';
import { useProjectThreads } from './env.js';
import { operatorInstructions } from './operator.js';

vi.setConfig({ testTimeout: 90_000 });

let server: Awaited<ReturnType<typeof startTestPlatform>>;
let directory: string;
const stops: Array<() => Promise<unknown> | unknown> = [];

beforeEach(async () => {
  server = await startTestPlatform();
  directory = mkdtempSync(join(tmpdir(), 'workstation-operator-'));
  // Nothing of the person running the tests (skills, settings, threads) reaches it.
  vi.stubEnv('HOME', directory);
  vi.stubEnv('MASTRA_APP_DATA_DIR', join(directory, 'app-data'));
  // Mastra Code configured as anyone would, here for the fixture's scripted Gateway.
  vi.stubEnv('MASTRA_GATEWAY_URL', server.gateway.gatewayUrl);
  vi.stubEnv('MASTRA_GATEWAY_API_KEY', server.gateway.gatewayApiKey);
  vi.stubEnv('MASTRACODE_DISABLE_UNIX_SOCKET_PUBSUB', '1');
  vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '1');
});

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  await server.close();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

/**
 * Mastra Code with the Workstation's host instructions, on storage that outlives it like a restart's;
 * with `project`, filing its threads as the Workstation does for that project.
 */
async function startMastraCode(options: { project?: string; platformProject?: string } = {}) {
  const env: NodeJS.ProcessEnv = {};
  if (options.project) useProjectThreads(options.project, env);
  vi.stubEnv('MASTRA_RESOURCE_ID', env.MASTRA_RESOURCE_ID);
  const settingsPath = join(directory, 'settings.json');
  const model = 'mastra/openai/gpt-5-mini';
  writeFileSync(
    settingsPath,
    JSON.stringify({
      onboarding: { skippedAt: '2026-01-01T00:00:00.000Z', version: 1 },
      models: { activeModelPackId: null, modeDefaults: { build: model, plan: model, fast: model } },
    }),
  );
  const platformProject = options.platformProject ?? projectId;
  const project = server.platform.getProject(platformProject);
  const code = await createMastraCode({
    cwd: directory,
    homeDir: directory,
    configDir: '.mastracode-test',
    settingsPath,
    pubsub: new EventEmitterPubSub(),
    disableMcp: true,
    disableHooks: true,
    disableEnvFile: true,
    disablePlugins: true,
    disableGithubSignals: true,
    createInitialThread: false,
    hostInstructions: operatorInstructions(project, platformProject, 'Workstation tools.'),
  });
  stops.push(async () => {
    // A restarted process starts without this one's claim on the thread.
    code.releaseThreadClaims();
    await code.controller.stopIntervals();
  });
  const session = await code.controller.createSession({
    id: `session-${stops.length}`,
    ...(options.project ? {} : { resourceId: 'user-1' }),
  });
  const ask = async (prompt: string) => {
    await session.sendMessage({ content: prompt });
    await vi.waitFor(() => expect(session.run.isRunning()).toBe(false), { timeout: 60_000 });
    // The turn's own request, not a title written on the side.
    const call = server.gatewayCalls.findLast(
      call => call.wire.includes(prompt) && call.wire.includes('Acting as operator'),
    );
    if (!call) throw new Error(`No model request carried "${prompt}" with the operator instructions.`);
    expect(call.wire).not.toContain('superset-');
    return call.wire;
  };
  return { session, ask };
}

it('gives a fresh Mastra Code thread the team as it was when the thread started, and how to lead it', async () => {
  const first = await startMastraCode();
  await first.session.thread.create();
  const threadId = first.session.thread.getId()!;
  const opening = await first.ask('What can the team do?');
  expect(opening).toContain('Acting as operator');
  expect(opening).toContain('delegate_task');
  expect(opening).toContain('Team snapshot');
  expect(opening).toContain('Support (`support`)');
  expect(opening).toContain('Publisher (`publisher`)');

  // The team changes mid-thread: this thread keeps the team it started with, so its prompt stays put.
  await server.platform.getProject(projectId).createAgent({ name: 'Researcher', instructions: 'Find sources.' });
  const later = await first.ask('And now?');
  expect(later).not.toContain('Researcher');
  expect(later.match(/Team snapshot[^\\]*/)?.[0]).toBe(opening.match(/Team snapshot[^\\]*/)?.[0]);

  // A fresh thread takes its own snapshot, which has the new agent.
  await first.session.thread.create();
  expect(await first.ask('Who is on the team?')).toContain('Researcher');

  // The first thread's snapshot is kept on the thread, so a restarted Mastra Code resuming it reads the same team.
  await stops.pop()!();
  const restarted = await startMastraCode();
  await restarted.session.thread.switch({ threadId });
  const resumed = await restarted.ask('Back again.');
  expect(resumed).not.toContain('Researcher');
  expect(resumed).toContain('Support (`support`)');
});

it('tells a thread when the team couldn’t be read, and reads it on the next turn', async () => {
  const mastraCode = await startMastraCode();
  await mastraCode.session.thread.create();
  server.failAgentLists(503);
  const failed = await mastraCode.ask('Who is around?');
  expect(failed).toContain("the project's managed agents couldn't be read when this thread started");
  expect(failed).not.toContain('Support (`support`)');

  server.failAgentLists(undefined);
  expect(await mastraCode.ask('Try again.')).toContain('Support (`support`)');
});

it("keeps each project's Mastra Code threads apart, and a project's own across restarts", async () => {
  const first = await startMastraCode({ project: 'project-a' });
  await first.session.thread.create();
  await first.ask('Hello from project A.');
  const threadA = first.session.thread.getId();

  const other = await startMastraCode({ project: 'project-b' });
  expect(other.session.identity.getResourceId()).toBe('workstation-project-b');
  expect((await other.session.thread.list()).map(thread => thread.id)).not.toContain(threadA);

  const again = await startMastraCode({ project: 'project-a' });
  expect((await again.session.thread.list()).map(thread => thread.id)).toContain(threadA);
});

it("gives a thread opened in another project that project's team, and says the thread moved", async () => {
  const first = await startMastraCode();
  await first.session.thread.create();
  expect(await first.ask('Who is on the team?')).toContain('Support (`support`)');
  const threadId = first.session.thread.getId()!;

  const elsewhere = await startMastraCode({ platformProject: secondProjectId });
  await elsewhere.session.thread.switch({ threadId });
  const moved = await elsewhere.ask('And in this project?');
  expect(moved).toContain('Scout (`scout`): Finds new leads.');
  expect(moved).not.toContain('Support (`support`)');
  expect(moved).toContain(`The thread started in project \`${projectId}\``);

  // Back where it started, it reads that project's team again.
  const home = await startMastraCode();
  await home.session.thread.switch({ threadId });
  const back = await home.ask('Home again.');
  expect(back).toContain('Support (`support`)');
  expect(back).not.toContain('Scout');
});
