import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Auth is out of scope here; the platform routes run against a real HTTP server.
vi.mock('../auth/credentials.js', () => ({ getToken: vi.fn().mockResolvedValue('tok') }));
vi.mock('../auth/orgs.js', () => ({
  resolveCurrentOrg: vi.fn().mockResolvedValue({ orgId: 'org-1', orgName: 'Org' }),
}));

const { defineProjectRenameCommand, projectRenameAction } = await import('./rename.js');
const { warnOnProjectNameMismatch } = await import('./name-mismatch.js');
const p = await import('@clack/prompts');

interface FakeProject {
  id: string;
  name: string;
  slug: string;
  organizationId: string;
}

let server: Server;
let projects: FakeProject[];
let patches: Array<{ id: string; body: unknown; org: string | undefined }>;
let rejectWith: { status: number; detail: string } | null;

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  if (req.method === 'GET' && req.url === '/v1/projects') {
    // Per org, like the platform.
    const org = req.headers['x-organization-id'];
    return json(res, 200, { projects: projects.filter(p => p.organizationId === org) });
  }
  const match = req.url?.match(/^\/v1\/projects\/([^/]+)$/);
  if (req.method === 'PATCH' && match) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { name: string };
    const id = decodeURIComponent(match[1]!);
    patches.push({ id, body, org: req.headers['x-organization-id'] as string | undefined });
    if (rejectWith) return json(res, rejectWith.status, { detail: rejectWith.detail });
    const project = projects.find(p => p.id === id)!;
    project.name = body.name;
    return json(res, 200, project);
  }
  json(res, 404, { detail: 'Not found' });
}

let dir: string;
const cwd = process.cwd();

beforeAll(async () => {
  server = createServer((req, res) => void handle(req, res));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.MASTRA_PLATFORM_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  delete process.env.MASTRA_PLATFORM_API_URL;
  await new Promise(resolve => server.close(resolve));
});

beforeEach(async () => {
  projects = [
    { id: 'proj-1', name: 'old-name', slug: 'old-name', organizationId: 'org-1' },
    { id: 'proj-2', name: 'other', slug: 'other', organizationId: 'org-1' },
    { id: 'proj-3', name: 'elsewhere', slug: 'elsewhere', organizationId: 'org-2' },
  ];
  patches = [];
  rejectWith = null;
  delete process.env.MASTRA_PROJECT_ID;
  delete process.env.MASTRA_ORG_ID;
  dir = await mkdtemp(join(tmpdir(), 'mastra-rename-'));
  process.chdir(dir);
});

afterEach(async () => {
  process.chdir(cwd);
  await rm(dir, { recursive: true, force: true });
});

async function linkProject(config: Record<string, unknown>, file = '.mastra-project.json') {
  await writeFile(join(dir, file), JSON.stringify(config));
}

async function readConfig(file = '.mastra-project.json') {
  return JSON.parse(await readFile(join(dir, file), 'utf-8')) as Record<string, unknown>;
}

/** Split a command line the way a POSIX shell does for the quoting the hint uses. */
function shellWords(line: string): string[] {
  const words: string[] = [];
  let word = '';
  let started = false;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === "'") quoted = false;
      else word += ch;
    } else if (ch === "'") {
      quoted = started = true;
    } else if (ch === '\\') {
      word += line[++i] ?? '';
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) words.push(word);
      word = '';
      started = false;
    } else {
      word += ch;
      started = true;
    }
  }
  if (started) words.push(word);
  return words;
}

/** Deploy warning for a stale local name, then run its suggested command through the real CLI definition. */
async function runSuggestedRename(input: { targetDir: string; configFile?: string; localName: string }) {
  const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
  await warnOnProjectNameMismatch({
    token: 'tok',
    orgId: 'org-1',
    projectId: 'proj-3',
    projectConfig: { projectId: 'proj-3', projectName: input.localName },
    targetDir: input.targetDir,
    configFile: input.configFile,
    fetchProjectList: async () => [{ id: 'proj-3', name: 'elsewhere', slug: 'elsewhere', organizationId: 'org-2' }],
  });
  const hint = String(warn.mock.calls[0]?.[0]);
  warn.mockRestore();
  const command = hint.slice(hint.indexOf('mastra project rename'));
  expect(command.startsWith('mastra project rename')).toBe(true);

  const program = new Command().exitOverride();
  defineProjectRenameCommand(program.command('project')).action(projectRenameAction);
  await program.parseAsync(shellWords(command).slice(1), { from: 'user' });
  return command;
}

describe('mastra project rename', () => {
  it('renames the linked project and updates the local config', async () => {
    await linkProject({
      projectId: 'proj-1',
      projectName: 'old-name',
      projectSlug: 'old-name',
      organizationId: 'org-1',
    });

    await projectRenameAction('new-name');

    expect(patches).toEqual([{ id: 'proj-1', body: { name: 'new-name' }, org: 'org-1' }]);
    expect(projects[0]!.name).toBe('new-name');
    // Only the name changes; the slug stays.
    expect(await readConfig()).toEqual({
      projectId: 'proj-1',
      projectName: 'new-name',
      projectSlug: 'old-name',
      organizationId: 'org-1',
    });
  });

  it('renames the project --project names, leaving a config for another project alone', async () => {
    const other = { projectId: 'proj-1', projectName: 'old-name', organizationId: 'org-1' };
    await linkProject(other);

    await projectRenameAction('renamed', { project: 'other' });

    expect(patches.map(patch => patch.id)).toEqual(['proj-2']);
    expect(await readConfig()).toEqual(other);
  });

  it('uses the project in an explicit --config file', async () => {
    await linkProject({ projectId: 'proj-2', projectName: 'other', organizationId: 'org-1' }, 'staging.json');

    await projectRenameAction('renamed', { config: 'staging.json' });

    expect(patches.map(patch => patch.id)).toEqual(['proj-2']);
    expect((await readConfig('staging.json')).projectName).toBe('renamed');
  });

  it("shows the platform's error when it rejects the name, and changes nothing", async () => {
    await linkProject({ projectId: 'proj-1', projectName: 'old-name', organizationId: 'org-1' });
    rejectWith = { status: 400, detail: 'Project name must be 1-64 characters' };

    await expect(projectRenameAction('x'.repeat(100))).rejects.toThrow('Project name must be 1-64 characters');
    expect((await readConfig()).projectName).toBe('old-name');
  });

  it("doesn't call the platform when the name is already right", async () => {
    await linkProject({ projectId: 'proj-1', projectName: 'old-name', organizationId: 'org-1' });

    await projectRenameAction('old-name');

    expect(patches).toEqual([]);
  });

  it('rejects an empty name before calling the platform', async () => {
    await expect(projectRenameAction('   ')).rejects.toThrow('Pass the new project name');
    expect(patches).toEqual([]);
  });

  it("fails, renaming nothing, when the --config file doesn't link a project", async () => {
    // A linked default config must not be renamed in its place.
    await linkProject({ projectId: 'proj-1', projectName: 'old-name', organizationId: 'org-1' });

    await expect(projectRenameAction('renamed', { config: 'stagin.json' })).rejects.toThrow(
      'No linked project in stagin.json',
    );
    expect(patches).toEqual([]);
  });

  it('renames the --project project when --config links nothing, leaving that file alone', async () => {
    await writeFile(join(dir, 'empty.json'), '{}');

    await projectRenameAction('renamed', { project: 'proj-2', config: 'empty.json' });

    expect(patches).toEqual([{ id: 'proj-2', body: { name: 'renamed' }, org: 'org-1' }]);
    expect(await readConfig('empty.json')).toEqual({});
  });

  it("uses the linked config's organization, not the current one", async () => {
    await linkProject({ projectId: 'proj-3', projectName: 'elsewhere', organizationId: 'org-2' });

    await projectRenameAction('renamed');

    expect(patches).toEqual([{ id: 'proj-3', body: { name: 'renamed' }, org: 'org-2' }]);
  });

  describe("the deploy warning's suggested command, run as printed", () => {
    // Current org is org-1; the config links proj-3 in org-2.
    it('renames a project linked in another org through its --config', async () => {
      await linkProject(
        { projectId: 'proj-3', projectName: 'local-name', projectSlug: 'elsewhere', organizationId: 'org-2' },
        'staging.json',
      );

      await runSuggestedRename({ targetDir: dir, configFile: 'staging.json', localName: 'local-name' });

      expect(patches).toEqual([{ id: 'proj-3', body: { name: 'local-name' }, org: 'org-2' }]);
      expect((await readConfig('staging.json')).projectName).toBe('local-name');
    });

    it('passes a dash-prefixed name as the name, not an option', async () => {
      await linkProject({ projectId: 'proj-3', projectName: '-beta', organizationId: 'org-2' });

      await runSuggestedRename({ targetDir: dir, localName: '-beta' });

      expect(patches).toEqual([{ id: 'proj-3', body: { name: '-beta' }, org: 'org-2' }]);
      expect((await readConfig()).projectName).toBe('-beta');
    });

    it("uses the deployed directory's default config when the deploy ran from elsewhere", async () => {
      // `mastra deploy apps/weather` from the repo root: the root has a config for another project.
      await mkdir(join(dir, 'apps', 'weather'), { recursive: true });
      await linkProject({ projectId: 'proj-1', projectName: 'old-name', organizationId: 'org-1' });
      await linkProject(
        { projectId: 'proj-3', projectName: 'local-name', organizationId: 'org-2' },
        'apps/weather/.mastra-project.json',
      );

      const command = await runSuggestedRename({
        targetDir: join(process.cwd(), 'apps', 'weather'),
        localName: 'local-name',
      });

      expect(command).toContain('--config=apps/weather/.mastra-project.json');
      expect(patches).toEqual([{ id: 'proj-3', body: { name: 'local-name' }, org: 'org-2' }]);
      expect((await readConfig('apps/weather/.mastra-project.json')).projectName).toBe('local-name');
      expect((await readConfig()).projectName).toBe('old-name');
    });
  });

  it('uses the current org for a --project the config does not link', async () => {
    await linkProject({ projectId: 'proj-3', projectName: 'elsewhere', organizationId: 'org-2' });

    await projectRenameAction('renamed', { project: 'proj-2' });

    expect(patches).toEqual([{ id: 'proj-2', body: { name: 'renamed' }, org: 'org-1' }]);
  });

  it('treats an empty --project as omitted, renaming the --config project', async () => {
    await linkProject({ projectId: 'proj-1', projectName: 'old-name', organizationId: 'org-1' });
    await linkProject({ projectId: 'proj-2', projectName: 'other', organizationId: 'org-1' }, 'staging.json');

    await projectRenameAction('renamed', { project: '', config: 'staging.json' });

    expect(patches.map(patch => patch.id)).toEqual(['proj-2']);
    expect((await readConfig('staging.json')).projectName).toBe('renamed');
  });

  it('prefers MASTRA_ORG_ID over the linked config', async () => {
    await linkProject({ projectId: 'proj-1', projectName: 'old-name', organizationId: 'org-2' });
    process.env.MASTRA_ORG_ID = 'org-1';

    await projectRenameAction('renamed');

    expect(patches).toEqual([{ id: 'proj-1', body: { name: 'renamed' }, org: 'org-1' }]);
  });
});
