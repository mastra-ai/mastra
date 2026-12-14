import { stripVTControlCharacters } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mastraCli, startPlatformApi } from '../platform/__fixtures__/platform-api.js';

let platform: Awaited<ReturnType<typeof startPlatformApi>>;
let cli: Awaited<ReturnType<typeof mastraCli>>;
let projectId: string;

beforeAll(async () => {
  platform = await startPlatformApi();
});
afterAll(() => platform.close());
afterEach(() => cli?.cleanup());

beforeEach(async () => {
  cli = await mastraCli(platform.url);
  projectId = (await cli.json<{ id: string }>(['projects', 'create', 'Research Bot'])).id;
  cli.env.MASTRA_PROJECT_ID = projectId;
}, 60_000);

describe('mastra browsers', () => {
  it('starts a session in production, inspects it and ends it', async () => {
    const created = await cli.run([
      'browsers',
      'create',
      '--idle-timeout',
      '120',
      '--viewport',
      '1280x720',
      '--record',
    ]);
    expect(created.exitCode, created.stderr).toBe(0);
    const stdout = stripVTControlCharacters(created.stdout);
    const id = stdout.match(/Started browser session (brs_\d+)/)![1]!;
    expect(stdout).toContain('It ends after 120 seconds idle.');
    const production = platform.environments.find(e => e.projectId === projectId && e.type === 'production')!;
    expect(platform.browsers.get(id)).toMatchObject({
      environmentId: production.id,
      idleTimeoutSeconds: 120,
      viewport: { width: 1280, height: 720 },
      recording: true,
    });
    expect(platform.browsers.get(id)).not.toHaveProperty('stealth', true);

    expect((await cli.json<{ id: string }[]>(['browsers', 'list'])).map(s => s.id)).toEqual([id]);
    expect(await cli.json(['browsers', 'show', id])).toMatchObject({ id, status: 'running' });

    const watch = await cli.run(['browsers', 'live-view', id]);
    expect(watch.exitCode).toBe(1);
    expect(watch.stderr.trim()).toBe(
      "Error: This browser's live view always lets the viewer click and type. Pass --interactive to get its URL.",
    );
    const drive = await cli.json<{ url: string }>(['browsers', 'live-view', id, '--interactive']);
    expect(drive.url).toContain('readOnly=false');
    expect((await cli.json<{ url: string }>(['browsers', 'cdp-url', id, '--ttl', '60'])).url).toContain('ttl=60');

    expect(await cli.json(['browsers', 'recordings', id])).toEqual([
      expect.objectContaining({ recordingId: `rec_${id}`, status: 'ready' }),
    ]);

    await cli.json(['browsers', 'end', id]);
    expect(platform.browsers.get(id)).toMatchObject({ status: 'ended', endReason: 'user' });
    expect(await cli.json(['browsers', 'list'])).toEqual([]);
    expect((await cli.json<{ id: string }[]>(['browsers', 'list', '--all'])).map(s => s.id)).toEqual([id]);

    const ended = await cli.run(['browsers', 'cdp-url', id]);
    expect(ended.exitCode).not.toBe(0);
    expect(ended.stderr).toContain('Browser session has ended');
  }, 180_000);

  it('pages through activity and reports usage', async () => {
    const { id } = await cli.json<{ id: string }>(['browsers', 'create']);
    const first = await cli.run(['browsers', 'activity', id, '--limit', '2']);
    expect(first.exitCode, first.stderr).toBe(0);
    expect(stripVTControlCharacters(first.stdout)).toContain('Visited page 1');
    expect(stripVTControlCharacters(first.stdout)).toContain(`mastra browsers activity ${id} --cursor 2`);
    const rest = await cli.json<{ entries: { message: string }[]; nextCursor: string | null }>([
      'browsers',
      'activity',
      id,
      '--cursor',
      '2',
    ]);
    expect(rest).toEqual({ entries: [expect.objectContaining({ message: 'Visited page 2' })], nextCursor: null });

    const usage = await cli.json<{ since: string; sessions: number; live: number }>([
      'browsers',
      'usage',
      '--days',
      '7',
    ]);
    expect(usage).toMatchObject({ since: 'days=7', sessions: 1, live: 1 });
  }, 120_000);

  it('shows capabilities and rejects a malformed viewport', async () => {
    const caps = await cli.run(['browsers', 'capabilities']);
    expect(caps.exitCode, caps.stderr).toBe(0);
    expect(stripVTControlCharacters(caps.stdout)).toContain('Live view:    watch and interact');

    // Bad values are refused with commander's one-line error, not a stack trace, before any request.
    const bad = await cli.run(['browsers', 'create', '--viewport', 'big']);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.trim()).toBe(
      "error: option '--viewport <WIDTHxHEIGHT>' argument 'big' is invalid. Expected WIDTHxHEIGHT, e.g. 1280x720.",
    );
    const nan = await cli.run(['browsers', 'create', '--idle-timeout', '5m']);
    expect(nan.exitCode).toBe(1);
    expect(nan.stderr.trim()).toBe(
      "error: option '--idle-timeout <seconds>' argument '5m' is invalid. Expected a whole number.",
    );
    expect([...platform.browsers.values()].filter(b => b.platformProjectId === projectId)).toEqual([]);
  }, 60_000);
});
