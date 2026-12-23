import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mastraCli, startPlatformApi } from './__fixtures__/platform-api.js';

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

describe('mastra projects', () => {
  it('validates a config and returns a resumable setup link without creating the project', async () => {
    const count = platform.projects.size;
    const file = join(cli.env.HOME!, 'project.yaml');
    await writeFile(file, 'version: 1\nproject:\n  name: Research Bot\n');
    const args = ['projects', 'create', '--config', file];
    expect(await cli.json([...args, '--validate-only'])).toEqual({ valid: true });
    cli.env.MASTRA_STUDIO_URL = platform.url;
    const setup = await cli.json<{ setupUrl: string; setupId: string }>(args);
    expect(setup.setupUrl).toBe(`${platform.url}/orgs/org_1/projects/create/config/${setup.setupId}`);
    await writeFile(file, 'version: 2');
    const invalid = await cli.run([...args, '--no-open']);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain(
      [
        `The project config is invalid (2 problems) in ${file}:`,
        '  version: Found 2. Allowed values: 1.',
        '  project: Missing required field "project" (object).',
        'See https://mastra.ai/reference/cli/project-config',
      ].join('\n'),
    );
    expect(platform.projects.size).toBe(count);
  }, 120_000);

  it('reads a JSON config', async () => {
    const file = join(cli.env.HOME!, 'project.json');
    await writeFile(file, JSON.stringify({ version: 1, project: { name: 'Research Bot' } }));
    expect(await cli.json(['projects', 'create', '--config', file, '--validate-only'])).toEqual({ valid: true });
  }, 60_000);

  it('rejects a config it cannot read, saying where the problem is, before calling the platform', async () => {
    const count = platform.projects.size;
    const stderr = async (args: string[]) => {
      const result = await cli.run(['projects', 'create', ...args]);
      expect(result.exitCode).toBe(1);
      return result.stderr;
    };
    const yaml = join(cli.env.HOME!, 'project.yaml');
    await writeFile(yaml, 'version: 1\nproject:\n  name: [Research Bot\n');
    expect(await stderr(['--config', yaml, '--validate-only'])).toMatch(
      new RegExp(`Invalid project config in ${yaml}: .* at line 4, column 1`),
    );
    await writeFile(yaml, 'version: 1\nproject: &project\n  name: Research Bot\ncopy: *project\n');
    expect(await stderr(['--config', yaml, '--validate-only'])).toContain(
      `Invalid project config in ${yaml}: YAML aliases (*name) are not allowed.`,
    );
    const json = join(cli.env.HOME!, 'project.json');
    await writeFile(json, '{\n  "version": 1\n  "project": {}\n}');
    expect(await stderr(['--config', json, '--validate-only'])).toMatch(
      new RegExp(`Invalid project config in ${json}: .*line 3 column 3`),
    );
    expect(await stderr(['Research Bot', '--config', yaml])).toContain(
      'Set the name and region in the project config.',
    );
    expect(await stderr(['Research Bot', '--validate-only'])).toContain('--validate-only and --no-open need --config');
    expect(await stderr(['Research Bot', '--no-open'])).toContain('--validate-only and --no-open need --config');
    expect(platform.projects.size).toBe(count);
  }, 120_000);

  it('creates, lists and deletes projects in the organization', async () => {
    const listed = await cli.json<{ id: string; slug: string }[]>(['projects', 'list']);
    expect(listed).toContainEqual(expect.objectContaining({ id: projectId, slug: 'research-bot' }));

    // Deleting a project takes everything in it, so it needs --yes when nobody can confirm.
    const unconfirmed = await cli.run(['projects', 'delete', projectId]);
    expect(unconfirmed.exitCode).toBe(1);
    expect(unconfirmed.stderr.trim()).toBe('Error: Pass --yes to delete project research-bot and everything in it.');
    expect(platform.projects.has(projectId)).toBe(true);

    await cli.json(['projects', 'delete', projectId, '--yes']);
    expect(platform.projects.has(projectId)).toBe(false);

    const other = await cli.json<{ id: string }>(['projects', 'create', 'Scratch Pad']);
    await cli.json(['projects', 'delete', 'scratch-pad', '-y']);
    expect(platform.projects.has(other.id)).toBe(false);

    const missing = await cli.run(['projects', 'delete', 'no-such-project', '--yes']);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.trim()).toBe('Error: Project not found: no-such-project');
  }, 120_000);

  it('targets a project by its slug', async () => {
    delete cli.env.MASTRA_PROJECT_ID;
    // Its own name, so a project another test left behind can't share the slug.
    const target = await cli.json<{ id: string; slug: string }>(['projects', 'create', 'Slug Target']);
    const memory = await cli.json<{ id: string }>(['memory', 'create', 'notes', '--project', target.slug]);
    expect(platform.resources.get(memory.id)?.projectId).toBe(target.id);
  }, 120_000);
});

describe('provisioning commands', () => {
  it('waits for Memory, Knowledge and file systems to be ready', async () => {
    const memory = await cli.json<{ id: string; status: string }>(['memory', 'create', 'notes']);
    const knowledge = await cli.json<{ id: string; status: string }>(['knowledge', 'create']);
    const filesystem = await cli.json<{ id: string; status: string }>(['filesystems', 'create', 'uploads']);
    expect([memory.status, knowledge.status, filesystem.status]).toEqual(['ready', 'ready', 'ready']);

    expect((await cli.json<{ id: string }[]>(['memory', 'list'])).map(i => i.id)).toEqual([memory.id]);
    expect((await cli.json<{ id: string }[]>(['knowledge', 'list'])).map(i => i.id)).toEqual([knowledge.id]);
    expect((await cli.json<{ id: string }[]>(['filesystems', 'list'])).map(i => i.id)).toEqual([filesystem.id]);

    const unconfirmed = await cli.run(['filesystems', 'delete', filesystem.id]);
    expect(unconfirmed.exitCode).toBe(1);
    expect(unconfirmed.stderr.trim()).toBe(
      `Error: Pass --yes to delete file system ${filesystem.id} and the files in it.`,
    );
    expect((await cli.json<{ id: string }[]>(['filesystems', 'list'])).map(i => i.id)).toEqual([filesystem.id]);

    await cli.json(['filesystems', 'delete', filesystem.id, '--yes']);
    expect(await cli.json<unknown[]>(['filesystems', 'list'])).toEqual([]);
  }, 180_000);

  it('returns while still provisioning with --no-wait', async () => {
    const memory = await cli.json<{ status: string }>(['memory', 'create', 'notes', '--no-wait']);
    expect(memory.status).toBe('provisioning');
  }, 60_000);

  it('tells the user which variable to set after provisioning', async () => {
    const result = await cli.run(['memory', 'create', 'notes']);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/MASTRA_MEMORY_INSTANCE_ID=memory_\d+/);
  }, 60_000);

  it('scopes a Memory instance to the environment named by --env', async () => {
    const staging = { id: 'env_staging', projectId, name: 'Staging', slug: 'staging', type: 'staging' };
    platform.environments.push(staging);
    const memory = await cli.json<{ id: string }>(['memory', 'create', 'notes', '--env', 'staging']);
    expect(platform.resources.get(memory.id)?.environmentId).toBe(staging.id);

    const missing = await cli.run(['memory', 'create', 'notes', '--env', 'qa']);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.trim()).toBe('Error: Environment qa not found');
  }, 120_000);

  // Deleting an instance deletes its database too, and neither can be restored.
  it.each([
    ['memory', 'Memory', ['memory', 'create', 'notes']],
    ['knowledge', 'Knowledge', ['knowledge', 'create']],
  ])(
    'deletes a %s instance only with --yes when nobody can confirm',
    async (command, label, create) => {
      const instance = await cli.json<{ id: string }>(create);

      const unconfirmed = await cli.run([command, 'delete', instance.id]);
      expect(unconfirmed.exitCode).toBe(1);
      expect(unconfirmed.stderr.trim()).toBe(
        `Error: Pass --yes to delete ${label} instance ${instance.id} and the data stored in it.`,
      );
      expect(platform.resources.has(instance.id)).toBe(true);

      await cli.json([command, 'delete', instance.id, '--yes']);
      expect(platform.resources.has(instance.id)).toBe(false);
    },
    120_000,
  );
});

describe('mastra sandboxes', () => {
  it('starts a sandbox, runs commands in it, and destroys it', async () => {
    const sandbox = await cli.json<{ id: string }>(['sandboxes', 'create']);
    expect((await cli.json<{ id: string }[]>(['sandboxes', 'list'])).map(s => s.id)).toEqual([sandbox.id]);

    const echo = await cli.run(['sandboxes', 'exec', sandbox.id, '--', 'echo', 'hello', 'world']);
    expect(echo.exitCode, echo.stderr).toBe(0);
    expect(echo.stdout).toBe('hello world');

    const pwd = await cli.run(['sandboxes', 'exec', sandbox.id, '--cwd', '/srv/app', '--', 'pwd']);
    expect(pwd.stdout).toBe('/srv/app');
    expect(platform.commands.map(c => c.sandboxId)).toEqual([sandbox.id, sandbox.id]);
    // Arguments reach the sandbox's shell quoted, as they were typed.
    await cli.run(['sandboxes', 'exec', sandbox.id, '--', 'echo', "it's $HOME"]);
    expect(platform.commands.at(-1)?.command).toBe(`echo 'it'\\''s $HOME'`);
    // The program is quoted too, so a path with a space stays one word.
    await cli.run(['sandboxes', 'exec', sandbox.id, '--', '/opt/my tools/run', '--fast']);
    expect(platform.commands.at(-1)?.command).toBe(`'/opt/my tools/run' --fast`);

    await cli.json(['sandboxes', 'destroy', sandbox.id]);
    expect(platform.sandboxes.get(sandbox.id)?.status).toBe('destroyed');
    expect(await cli.json<unknown[]>(['sandboxes', 'list'])).toEqual([]);
  }, 180_000);

  it("exits with the command's exit code and shows its errors", async () => {
    const sandbox = await cli.json<{ id: string }>(['sandboxes', 'create']);
    const result = await cli.run(['sandboxes', 'exec', sandbox.id, '--', 'nope']);
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toContain('nope: command not found');
  }, 120_000);

  it('sets sandbox and command options from flags', async () => {
    const sandbox = await cli.json<{ id: string }>([
      'sandboxes',
      'create',
      '--idle-timeout',
      '30',
      '--public-ports',
      '--network-isolation',
      'PRIVATE',
    ]);
    expect(platform.sandboxes.get(sandbox.id)?.request).toMatchObject({
      idleTimeoutMinutes: 30,
      publicPorts: true,
      networkIsolation: 'PRIVATE',
    });

    const env = await cli.run(['sandboxes', 'exec', sandbox.id, '--var', 'GREETING=a=b', '--', 'printenv', 'GREETING']);
    expect(env.stdout).toBe('a=b');

    const slow = await cli.run(['sandboxes', 'exec', sandbox.id, '--timeout', '1', '--', 'sleep', '60']);
    expect(slow.exitCode).toBe(124);

    // Cut-short output is reported, and the command's own exit code still comes through.
    const long = await cli.run(['sandboxes', 'exec', sandbox.id, '--', 'yes']);
    expect(long.exitCode).toBe(3);
    expect(long.stdout).toBe('y\ny\ny\ny');
    expect(long.stderr).toContain('cut short');
    const longJson = await cli.run(['sandboxes', 'exec', sandbox.id, '--json', '--', 'yes']);
    expect(longJson.exitCode).toBe(3);
    expect(JSON.parse(longJson.stdout)).toMatchObject({ exitCode: 3, truncated: true });
    expect(env.stderr).not.toContain('cut short');

    const secret = 'sk_live_not_a_pair';
    const bad = await cli.run(['sandboxes', 'exec', sandbox.id, '--var', 'A=1', '--var', secret, '--', 'echo']);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.trim()).toBe('Error: --var 2 expects KEY=VALUE');
    expect(bad.stdout + bad.stderr).not.toContain(secret);
  }, 180_000);

  it('runs sandboxes on E2B even when SANDBOX_PROVIDER says Railway', async () => {
    cli.env.SANDBOX_PROVIDER = 'railway';
    try {
      const created = await cli.json<{ id: string }>(['sandboxes', 'create']);
      expect(platform.sandboxes.get(created.id)?.provider).toBe('e2b');

      const result = await cli.run(['sandboxes', 'exec', created.id, '--', 'echo', 'on', 'e2b']);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toBe('on e2b');
      expect(platform.commands.at(-1)).toEqual({ sandboxId: created.id, command: 'echo on e2b' });
    } finally {
      delete cli.env.SANDBOX_PROVIDER;
    }
  }, 120_000);

  it('fails instead of starting a new sandbox when the id is wrong', async () => {
    const before = platform.sandboxes.size;
    const result = await cli.run(['sandboxes', 'exec', 'sbx_typo', '--', 'echo', 'hi']);
    expect(result.exitCode).toBe(1);
    expect(platform.sandboxes.size).toBe(before);
    expect(platform.commands).not.toContainEqual(expect.objectContaining({ command: 'echo hi' }));
  }, 60_000);
});
