import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { projectId, startTestPlatform } from '../test-server.js';
import { CodingHost } from './host.js';
import type { CodingRunRecord } from './host.js';
import type { CodingEvent } from './run-bridge.js';

let server: Awaited<ReturnType<typeof startTestPlatform>>;
let apiUrl: string;
const hosts: CodingHost[] = [];

beforeAll(async () => {
  server = await startTestPlatform();
  apiUrl = process.env.MASTRA_WORKSPACE_PROXY_URL!;
  server.sandboxes.createRepo('demo', { 'README.md': '# Demo\n' });
});

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.dispose()));
  server.sandboxes.state.scenario = 'happy';
});

function host() {
  const events: { run: CodingRunRecord; event: CodingEvent }[] = [];
  const coding = new CodingHost({
    project: server.platform.getProject(projectId),
    gateway: () => ({ url: `${apiUrl}/gateway`, apiKey: 'msk_live_host_0123456789abcdef', model: 'openai/gpt-5-mini' }),
    onEvent: (run, event) => events.push({ run, event }),
    session: { pollMs: 25 },
  });
  hosts.push(coding);
  return { coding, events };
}

// Each test sets up a sandbox with real processes; under a loaded machine that has taken past 5s.
describe('coding host', { timeout: 30_000 }, () => {
  it('starts one run when two tasks arrive while the first is still setting up', async () => {
    server.sandboxes.state.scenario = 'hang';
    const { coding } = host();
    const creates = server.sandboxes.state.creates.length;

    // The second start comes while the first is creating the sandbox and installing Mastra Code.
    const [first, second] = await Promise.all([
      coding.start({ task: 'one', repoUrl: `${apiUrl}/git/demo`, autonomous: false }),
      coding.start({ task: 'two', repoUrl: `${apiUrl}/git/demo`, autonomous: false }),
    ]);

    expect(first).toMatchObject({ started: true });
    expect(second).toEqual({ started: false, message: 'Another coding task is still starting; wait for it.' });
    expect(server.sandboxes.state.creates.length).toBe(creates + 1);
    expect((await coding.list()).runs).toHaveLength(1);
    expect(coding.active?.runId).toBe(first.runId);

    // The one run is the one Esc stops.
    expect(await coding.stop()).toMatchObject({ stopped: first.runId });
    expect(coding.active).toBeUndefined();
  });

  it('gives the editor and a run starting beside it one sandbox', async () => {
    server.sandboxes.state.scenario = 'hang';
    const { coding } = host();
    const creates = server.sandboxes.state.creates.length;

    const [workspace, started] = await Promise.all([
      coding.workspace(),
      coding.start({ task: 'one', repoUrl: `${apiUrl}/git/demo`, autonomous: false }),
    ]);
    expect(started).toMatchObject({ started: true, sandboxId: workspace?.sandboxId });
    expect(server.sandboxes.state.creates.length).toBe(creates + 1);
  });

  it('frees the slot when a start fails, so the next one can run', async () => {
    const { coding } = host();
    const failed = await coding.start({ task: 'one', repoUrl: `${apiUrl}/git/missing`, autonomous: false });
    expect(failed).toMatchObject({ started: false });

    server.sandboxes.state.scenario = 'hang';
    expect(await coding.start({ task: 'two', repoUrl: `${apiUrl}/git/demo`, autonomous: false })).toMatchObject({
      started: true,
    });
  });

  it("says an answer for a run that isn't running didn't land", async () => {
    server.sandboxes.state.scenario = 'hang';
    const { coding } = host();
    await coding.start({ task: 'one', repoUrl: `${apiUrl}/git/demo`, autonomous: false });

    await expect(coding.respondApproval('run-elsewhere', 'call-1', true)).rejects.toThrow(
      "Run run-elsewhere isn't running, so it can't take an answer.",
    );
  });
});
