import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from '@babel/parser';
import * as prompts from '@clack/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DepsService } from '../../services/service.deps';
import { isInteractive } from '../auth/credentials';
import { init } from './init';
import { enableKnowledge, planMastraKnowledge, renderDiff } from './knowledge';

vi.mock('@clack/prompts', () => ({
  note: vi.fn(),
  confirm: vi.fn(),
  log: { error: vi.fn() },
  spinner: () => ({ start: vi.fn(), stop: vi.fn() }),
}));
vi.mock('../auth/credentials', () => ({ isInteractive: vi.fn(() => false) }));
// CI turns colors on; compare plain text so the assertions hold everywhere.
vi.mock('picocolors', async importOriginal => {
  const picocolors = (await importOriginal<{ default: typeof import('picocolors') }>()).default;
  return { default: picocolors.createColors(false) };
});

const MASTRA_INDEX = `import { Mastra } from '@mastra/core/mastra';
import { agent } from './agents/agent';

export const mastra = new Mastra({
  agents: { agent },
});
`;

const STARTER_AGENT = `export const agent = new Agent({
  id: 'agent',
  memory: new Memory({
    options: {},
  }),
});
`;

const KNOWLEDGE_ENTRY =
  "  knowledge: { knowledge: new Knowledge({ id: 'knowledge', scopes: knowledgeMemoryScopes(), tools: true }) },\n";
const SERVER_ENTRY = '  server: { apiRoutes: [...KNOWLEDGE_ROUTES] },\n';
const ROUTES_IMPORT = "import { KNOWLEDGE_ROUTES } from '@mastra/server/server-adapter';";
const ATTACHED_AGENT = "  knowledge: 'knowledge',\n  memory: new Memory({";

const directories: string[] = [];
const originalCwd = process.cwd();

/** A project whose package.json already has the Mastra packages, so nothing gets installed unless a test says so. */
async function createProject(index?: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-init-knowledge-'));
  directories.push(root);
  const packages = ['server', 'libsql', 'duckdb', 'memory', 'loggers', 'observability'];
  await fs.writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ dependencies: Object.fromEntries(packages.map(name => [`@mastra/${name}`, 'latest'])) }),
  );
  process.chdir(root);
  const dirPath = path.join(root, 'src', 'mastra');
  if (index !== undefined) {
    await fs.mkdir(path.join(dirPath, 'agents'), { recursive: true });
    await fs.writeFile(path.join(dirPath, 'index.ts'), index);
    await fs.writeFile(path.join(dirPath, 'agents', 'agent.ts'), STARTER_AGENT);
  }
  return dirPath;
}

const readIndex = (dirPath: string) => fs.readFile(path.join(dirPath, 'index.ts'), 'utf8');
const readAgent = (dirPath: string) => fs.readFile(path.join(dirPath, 'agents', 'agent.ts'), 'utf8');
const compiles = (source: string) => () => parse(source, { sourceType: 'module', plugins: ['typescript'] });

beforeEach(() => {
  vi.mocked(isInteractive).mockReturnValue(false);
});

afterEach(async () => {
  process.chdir(originalCwd);
  vi.clearAllMocks();
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
});

describe('mastra init --knowledge', () => {
  it('registers Knowledge, mounts its Studio routes and attaches it to the starter agent', async () => {
    const dirPath = await createProject(MASTRA_INDEX);

    await expect(enableKnowledge({ dirPath, yes: true })).resolves.toEqual({
      applied: true,
      manual: false,
      agentUpdated: true,
      outcome: 'applied',
    });

    const index = await readIndex(dirPath);
    expect(index).toContain(ROUTES_IMPORT);
    expect(index).toContain(`new Mastra({\n${KNOWLEDGE_ENTRY}${SERVER_ENTRY}  agents: { agent },`);
    expect(compiles(index)).not.toThrow();
    expect(await readAgent(dirPath)).toContain(ATTACHED_AGENT);
  });

  describe('before changing files', () => {
    it('shows the changes and applies them once the user agrees', async () => {
      vi.mocked(isInteractive).mockReturnValue(true);
      vi.mocked(prompts.confirm).mockResolvedValue(true);
      const dirPath = await createProject(MASTRA_INDEX);

      await expect(enableKnowledge({ dirPath })).resolves.toMatchObject({ applied: true });

      // Each file reads as a diff: added lines marked +, with the surrounding lines for where they go.
      expect(prompts.note).toHaveBeenCalledWith(
        expect.stringContaining(
          [
            'src/mastra/index.ts',
            "+ import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';",
            `+ ${ROUTES_IMPORT}`,
            "  import { Mastra } from '@mastra/core/mastra';",
          ].join('\n'),
        ),
        'Knowledge (alpha): changes to apply',
      );
      expect(prompts.note).toHaveBeenCalledWith(
        expect.stringContaining(
          [
            '  export const mastra = new Mastra({',
            `+ ${KNOWLEDGE_ENTRY.trimEnd()}`,
            `+ ${SERVER_ENTRY.trimEnd()}`,
            '    agents: { agent },',
          ].join('\n'),
        ),
        'Knowledge (alpha): changes to apply',
      );
      expect(prompts.note).toHaveBeenCalledWith(
        expect.stringContaining(
          [
            '  export const agent = new Agent({',
            "    id: 'agent',",
            "+   knowledge: 'knowledge',",
            '    memory: new Memory({',
          ].join('\n'),
        ),
        'Knowledge (alpha): changes to apply',
      );
      expect(await readIndex(dirPath)).toContain(KNOWLEDGE_ENTRY);
    });

    it('changes nothing when the user declines', async () => {
      vi.mocked(isInteractive).mockReturnValue(true);
      vi.mocked(prompts.confirm).mockResolvedValue(false);
      const install = vi.spyOn(DepsService.prototype, 'installPackages');
      const dirPath = await createProject(MASTRA_INDEX);

      await expect(enableKnowledge({ dirPath })).resolves.toMatchObject({ applied: false, outcome: 'declined' });

      expect(await readIndex(dirPath)).toBe(MASTRA_INDEX);
      expect(await readAgent(dirPath)).toBe(STARTER_AGENT);
      expect(install).not.toHaveBeenCalled();
      expect(prompts.note).toHaveBeenCalledWith(expect.stringContaining('Nothing was changed.'), 'Knowledge (alpha)');
    });

    it('prints the changes instead of applying them when no one can answer and --yes is not set', async () => {
      const dirPath = await createProject(MASTRA_INDEX);

      await expect(enableKnowledge({ dirPath })).resolves.toMatchObject({ applied: false, outcome: 'printed' });

      expect(prompts.confirm).not.toHaveBeenCalled();
      expect(await readIndex(dirPath)).toBe(MASTRA_INDEX);
      expect(prompts.note).toHaveBeenCalledWith(
        expect.stringContaining(`Run with --yes to apply, or make these changes yourself:`),
        'Knowledge (alpha)',
      );
    });
  });

  it('marks added and removed lines and skips unchanged lines far from them', () => {
    const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].join('\n');
    const after = ['NEW', 'a', 'b', 'c', 'd', 'e', 'NEW', 'F', 'g'].join('\n');

    expect(renderDiff(before, after, 1)).toBe(['+ NEW', '  a', '⋮', '  e', '- f', '+ NEW', '+ F', '  g'].join('\n'));
  });

  it('previews and applies changes to a large entry file quickly', async () => {
    vi.mocked(isInteractive).mockReturnValue(true);
    vi.mocked(prompts.confirm).mockResolvedValue(true);
    // 8,000 registry entries: a full-file LCS table here would need tens of millions of cells.
    const registry = Array.from({ length: 8000 }, (_, index) => `  tool${index}: {},`).join('\n');
    const dirPath = await createProject(
      MASTRA_INDEX.replace('  agents: { agent },', `  agents: { agent },\n${registry}`),
    );

    const started = Date.now();
    await expect(enableKnowledge({ dirPath })).resolves.toMatchObject({ applied: true });

    expect(Date.now() - started).toBeLessThan(5000);
    expect(await readIndex(dirPath)).toContain(KNOWLEDGE_ENTRY);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining('+ ' + KNOWLEDGE_ENTRY.trimEnd()),
      expect.anything(),
    );
  });

  it.each([
    [{}, '@mastra/server@alpha'],
    [{ dependencies: { '@mastra/core': '^1.86.0' } }, '@mastra/server@1.86.0'],
    [{ devDependencies: { '@mastra/server': 'latest' } }, undefined],
  ])('installs @mastra/server only when package.json lacks it (%j)', async (manifest, installed) => {
    const install = vi.spyOn(DepsService.prototype, 'installPackages').mockResolvedValue(undefined as never);
    const dirPath = await createProject(MASTRA_INDEX);
    await fs.writeFile(path.join(dirPath, '..', '..', 'package.json'), JSON.stringify(manifest));

    await enableKnowledge({ dirPath, versionTag: 'alpha', yes: true });

    if (installed) expect(install).toHaveBeenCalledWith([installed]);
    else expect(install).not.toHaveBeenCalled();
  });

  it('shows the @mastra/server install, matched to the installed Core, in the preview', async () => {
    const dirPath = await createProject(MASTRA_INDEX);
    await fs.writeFile(
      path.join(dirPath, '..', '..', 'package.json'),
      JSON.stringify({ dependencies: { '@mastra/core': '1.90.0' } }),
    );

    await enableKnowledge({ dirPath });

    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining('Install @mastra/server@1.90.0'),
      'Knowledge (alpha)',
    );
  });

  it('stops before changing anything when @mastra/core or @mastra/server predate Knowledge', async () => {
    const install = vi.spyOn(DepsService.prototype, 'installPackages').mockResolvedValue(undefined as never);
    const dirPath = await createProject(MASTRA_INDEX);
    await fs.writeFile(
      path.join(dirPath, '..', '..', 'package.json'),
      JSON.stringify({ dependencies: { '@mastra/core': '^1.80.0', '@mastra/server': '1.80.0' } }),
    );

    await expect(enableKnowledge({ dirPath, yes: true })).resolves.toMatchObject({ outcome: 'outdated' });

    expect(install).not.toHaveBeenCalled();
    expect(await readIndex(dirPath)).toBe(MASTRA_INDEX);
    const message = vi.mocked(prompts.log.error).mock.calls[0]![0];
    expect(message).toContain('@mastra/core 1.80.0 (needs 1.82.0 or later)');
    expect(message).toContain('@mastra/server 1.80.0 (needs 1.82.0 or later)');
    expect(message).toContain('install @mastra/core@latest @mastra/server@latest');
  });

  it('leaves Knowledge for the user when the Mastra storage cannot hold it', async () => {
    const index = `import { UpstashStore } from '@mastra/upstash';\n${MASTRA_INDEX.replace(
      '  agents: { agent },',
      "  agents: { agent },\n  storage: new UpstashStore({ id: 'store', url: 'x', token: 'y' }),",
    )}`;
    const dirPath = await createProject(index);

    await expect(enableKnowledge({ dirPath, yes: true })).resolves.toMatchObject({ manual: true, agentUpdated: false });

    expect(await readIndex(dirPath)).toBe(index);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining("// Your Mastra storage doesn't support Knowledge."),
      'Knowledge (alpha)',
    );
  });

  it('follows a storage variable to the store it creates', async () => {
    const index = MASTRA_INDEX.replace(
      'export const mastra = new Mastra({\n',
      "const storage = new UpstashStore({ id: 'store', url: 'x', token: 'y' });\n\nexport const mastra = new Mastra({\n  storage,\n",
    );
    const dirPath = await createProject(`import { UpstashStore } from '@mastra/upstash';\n${index}`);

    await expect(enableKnowledge({ dirPath, yes: true })).resolves.toMatchObject({ manual: true, agentUpdated: false });

    expect(await readIndex(dirPath)).not.toContain('new Knowledge(');
  });

  it('leaves Knowledge for the user when it cannot tell what the storage is', async () => {
    const index = `import { createStorage } from './storage';\n${MASTRA_INDEX.replace(
      '  agents: { agent },',
      '  agents: { agent },\n  storage: createStorage(),',
    )}`;
    const dirPath = await createProject(index);

    await expect(enableKnowledge({ dirPath, yes: true })).resolves.toMatchObject({ manual: true });

    expect(await readIndex(dirPath)).toBe(index);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining("// Couldn't confirm that your Mastra storage supports Knowledge."),
      'Knowledge (alpha)',
    );
  });

  it('stops before changing anything when the storage adapter predates Knowledge', async () => {
    const install = vi.spyOn(DepsService.prototype, 'installPackages').mockResolvedValue(undefined as never);
    const index = `import { LibSQLStore } from '@mastra/libsql';\n${MASTRA_INDEX.replace(
      '  agents: { agent },',
      "  agents: { agent },\n  storage: new LibSQLStore({ id: 'store', url: 'file:./mastra.db' }),",
    )}`;
    const dirPath = await createProject(index);
    await fs.writeFile(
      path.join(dirPath, '..', '..', 'package.json'),
      JSON.stringify({
        dependencies: { '@mastra/core': '1.86.0', '@mastra/server': '1.86.0', '@mastra/libsql': '1.28.0' },
      }),
    );

    await expect(enableKnowledge({ dirPath, yes: true })).resolves.toMatchObject({ outcome: 'outdated' });

    expect(install).not.toHaveBeenCalled();
    expect(await readIndex(dirPath)).toBe(index);
    const message = vi.mocked(prompts.log.error).mock.calls[0]![0];
    expect(message).toContain('@mastra/libsql 1.28.0 (needs 1.29.0 or later)');
    expect(message).not.toContain('@mastra/core 1.86.0');
    // A newer adapter can need a newer Core, so the suggested command upgrades them together.
    expect(message).toContain('install @mastra/core@latest @mastra/server@latest @mastra/libsql@latest');
  });

  it('adds the routes to an existing apiRoutes list, keeping custom routes', async () => {
    const dirPath = await createProject(
      MASTRA_INDEX.replace(
        '  agents: { agent },',
        '  agents: { agent },\n  server: {\n    apiRoutes: [customRoute],\n  },',
      ),
    );

    await enableKnowledge({ dirPath, yes: true });

    expect(await readIndex(dirPath)).toContain('    apiRoutes: [customRoute, ...KNOWLEDGE_ROUTES],');
  });

  it('asks the user to extend apiRoutes it cannot edit, keeping what is there', async () => {
    const dirPath = await createProject(
      MASTRA_INDEX.replace('  agents: { agent },', '  agents: { agent },\n  server: {\n    apiRoutes: myRoutes,\n  },'),
    );

    await expect(enableKnowledge({ dirPath, yes: true })).resolves.toMatchObject({ manual: true });

    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining(
        '// Add to your existing server.apiRoutes, keeping the routes already there:\n...KNOWLEDGE_ROUTES,',
      ),
      'Knowledge (alpha)',
    );
  });

  it('adds the routes to a server block the project already has', async () => {
    const dirPath = await createProject(
      MASTRA_INDEX.replace('  agents: { agent },', '  agents: { agent },\n  server: {\n    port: 4000,\n  },'),
    );

    await enableKnowledge({ dirPath, yes: true });

    const index = await readIndex(dirPath);
    expect(index).toContain('  server: {\n    apiRoutes: [...KNOWLEDGE_ROUTES],\n    port: 4000,\n  },');
    expect(index.match(/server:/g)).toHaveLength(1);
    expect(compiles(index)).not.toThrow();
  });

  it('leaves a server option nested inside another setting alone', async () => {
    const deployer = '  deployer: new CustomDeployer({\n    server: {\n      region: "us",\n    },\n  }),';
    const dirPath = await createProject(
      MASTRA_INDEX.replace('  agents: { agent },', `  agents: { agent },\n${deployer}`),
    );

    await enableKnowledge({ dirPath, yes: true });

    const index = await readIndex(dirPath);
    expect(index).toContain(deployer);
    expect(index).toContain(`${SERVER_ENTRY}  agents: { agent },`);
  });

  it('adds only the routes when Knowledge was registered by hand, reusing its imports', async () => {
    const dirPath = await createProject(
      `import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';\n${MASTRA_INDEX.replace(
        'new Mastra({\n',
        `new Mastra({\n${KNOWLEDGE_ENTRY}`,
      )}`,
    );

    await enableKnowledge({ dirPath, yes: true });

    const index = await readIndex(dirPath);
    expect(index.match(/new Knowledge\(/g)).toHaveLength(1);
    expect(index.match(/from '@mastra\/core\/knowledge'/g)).toHaveLength(1);
    expect(index).toContain(SERVER_ENTRY);
  });

  it('reuses an existing Knowledge import instead of adding a second one', async () => {
    const dirPath = await createProject(`import { Knowledge } from '@mastra/core/knowledge';\n${MASTRA_INDEX}`);

    await enableKnowledge({ dirPath, yes: true });

    const index = await readIndex(dirPath);
    expect(index).toContain("import { knowledgeMemoryScopes } from '@mastra/core/knowledge';");
    expect(compiles(index)).not.toThrow();
  });

  it('mounts the routes when KNOWLEDGE_ROUTES is only mentioned in a comment', async () => {
    const dirPath = await createProject(`// TODO: mount KNOWLEDGE_ROUTES\n${MASTRA_INDEX}`);

    await enableKnowledge({ dirPath, yes: true });

    expect(await readIndex(dirPath)).toContain(SERVER_ENTRY);
  });

  it('adds Knowledge but leaves a server config it cannot merge into for the user', async () => {
    const dirPath = await createProject(
      MASTRA_INDEX.replace('  agents: { agent },', '  agents: { agent },\n  server: { port: 4000 },'),
    );

    await expect(enableKnowledge({ dirPath, yes: true })).resolves.toMatchObject({ applied: true, manual: true });

    const index = await readIndex(dirPath);
    expect(index).toContain(KNOWLEDGE_ENTRY);
    expect(index).toContain('  server: { port: 4000 },');
    expect(index).not.toContain('KNOWLEDGE_ROUTES');
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining(`${ROUTES_IMPORT}\n\n// In your server settings:\napiRoutes: [...KNOWLEDGE_ROUTES],`),
      'Knowledge (alpha)',
    );
  });

  it('changes nothing in a project that already has Knowledge and its routes', async () => {
    const dirPath = await createProject(MASTRA_INDEX);
    await enableKnowledge({ dirPath, yes: true });
    const [index, agent] = await Promise.all([readIndex(dirPath), readAgent(dirPath)]);

    await expect(enableKnowledge({ dirPath, yes: true })).resolves.toMatchObject({
      applied: false,
      manual: false,
      outcome: 'already_set_up',
    });

    expect(await readIndex(dirPath)).toBe(index);
    expect(await readAgent(dirPath)).toBe(agent);
  });

  it('does not point the agent at Knowledge registered under another key', async () => {
    const dirPath = await createProject(
      MASTRA_INDEX.replace('  agents: { agent },', '  knowledge: { docs },\n  agents: { agent },'),
    );

    await enableKnowledge({ dirPath, yes: true });

    expect(await readAgent(dirPath)).toBe(STARTER_AGENT);
    expect(prompts.note).toHaveBeenCalledWith(
      expect.stringContaining('set its knowledge option to the key your Knowledge is registered under'),
      'Knowledge (alpha)',
    );
  });

  it('fills in a config-less new Mastra()', async () => {
    const dirPath = await createProject(
      "import { Mastra } from '@mastra/core/mastra';\n\nexport const mastra = new Mastra();\n",
    );

    await enableKnowledge({ dirPath, yes: true });

    const index = await readIndex(dirPath);
    expect(index).toContain(`new Mastra({\n${KNOWLEDGE_ENTRY}${SERVER_ENTRY}});`);
    expect(compiles(index)).not.toThrow();
  });

  it('treats a quoted server key as the existing server settings', async () => {
    const dirPath = await createProject(
      MASTRA_INDEX.replace('  agents: { agent },', "  agents: { agent },\n  'server': {\n    port: 4000,\n  },"),
    );

    await enableKnowledge({ dirPath, yes: true });

    const index = await readIndex(dirPath);
    expect(index).toContain("  'server': {\n    apiRoutes: [...KNOWLEDGE_ROUTES],\n    port: 4000,\n  },");
    expect(index.match(/server'?:/g)).toHaveLength(1);
  });

  it.each([
    [
      'spreads in other settings, which could override what it adds',
      MASTRA_INDEX.replace('  agents', '  ...shared,\n  agents'),
    ],
    ['creates two Mastra instances', `${MASTRA_INDEX}\nexport const other = new Mastra({\n});\n`],
    [
      'passes a variable as its config',
      "import { Mastra } from '@mastra/core/mastra';\n\nexport const mastra = new Mastra(config);\n",
    ],
    ['already declares a name it would import', `type Knowledge = { source: string };\n${MASTRA_INDEX}`],
    ['only imports Knowledge as a type', `import { type Knowledge } from '@mastra/core/knowledge';\n${MASTRA_INDEX}`],
  ])('prints the full setup instead of editing an entry file that %s', async (_case, original) => {
    const dirPath = await createProject(original);

    await expect(enableKnowledge({ dirPath, yes: true })).resolves.toMatchObject({ manual: true, agentUpdated: false });

    expect(await readIndex(dirPath)).toBe(original);
    expect(await readAgent(dirPath)).toBe(STARTER_AGENT);
    expect(planMastraKnowledge(original).manual).toContain(KNOWLEDGE_ENTRY.trimEnd());
    expect(planMastraKnowledge(original).manual[0]).toMatch(/^import /);
  });

  it('attaches Knowledge to the agent generated by a fresh mastra init', async () => {
    const dirPath = await createProject();

    await expect(
      init({ components: ['agents'], addExample: true, knowledge: true, llmApiKey: 'test-key' }),
    ).resolves.toEqual({ success: true });

    expect(await readIndex(dirPath)).toContain(KNOWLEDGE_ENTRY);
    const agent = await fs.readFile(path.join(dirPath, 'agents', 'weather-agent.ts'), 'utf8');
    expect(agent).toContain("knowledge: 'knowledge'");
    expect(compiles(agent)).not.toThrow();
    expect(prompts.confirm).not.toHaveBeenCalled();
  });

  it('sets up Knowledge in a fresh mastra init without examples', async () => {
    const dirPath = await createProject();

    await init({ components: [], addExample: false, knowledge: true, llmApiKey: 'test-key' });

    const index = await readIndex(dirPath);
    expect(index).toContain(KNOWLEDGE_ENTRY);
    expect(index).toContain(SERVER_ENTRY);
    expect(compiles(index)).not.toThrow();
  });
});
