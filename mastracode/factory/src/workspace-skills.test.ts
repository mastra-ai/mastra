import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSkill } from '@mastra/core/skills';
import { LocalSkillSource, Workspace } from '@mastra/core/workspace';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_FACTORY_SKILLS_PATH, FactorySkillSource, resolveLocalFactorySkillsPath } from './workspace.js';

describe('deployed Factory skills', () => {
  let consumerRoot: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (consumerRoot) await rm(consumerRoot, { recursive: true, force: true });
  });

  it('serves custom build-output contents over installed bundled skills from the parent cwd (#27189)', async () => {
    consumerRoot = await mkdtemp(path.join(tmpdir(), 'factory-deployed-skills-'));
    const skillsRoot = path.join(consumerRoot, 'output', 'factory-skills');
    const customTriage =
      '---\nname: factory-triage\ndescription: Project triage\n---\nFollow the project triage rules.\n';
    for (const name of ['factory-triage', 'factory-review', 'project-skill']) {
      await mkdir(path.join(skillsRoot, name), { recursive: true });
      await writeFile(
        path.join(skillsRoot, name, 'SKILL.md'),
        customTriage.replace('name: factory-triage', `name: ${name}`),
      );
    }
    // Factory remains installed separately, with its own stock instructions.
    expect(BUNDLED_FACTORY_SKILLS_PATH.startsWith(consumerRoot)).toBe(false);
    const bundled = new LocalSkillSource({ basePath: BUNDLED_FACTORY_SKILLS_PATH });
    expect(String(await bundled.readFile('factory-triage/SKILL.md'))).not.toBe(customTriage);
    vi.spyOn(process, 'cwd').mockReturnValue(consumerRoot);

    const source = new FactorySkillSource(
      new LocalSkillSource({ basePath: consumerRoot }),
      [],
      undefined,
      async () => false,
    );
    const mount = path.resolve(path.parse(consumerRoot).root, '__mastracode_factory_skills__');
    expect(String(await source.readFile(path.join(mount, 'factory-triage', 'SKILL.md')))).toBe(customTriage);
    const names = (await source.readdir(mount)).map(entry => entry.name);
    expect(names).toContain('project-skill');
    const workspace = new Workspace({ skillSource: source, skills: [mount] });
    await expect(workspace.skills?.get('project-skill')).resolves.toMatchObject({
      name: 'project-skill',
      instructions: 'Follow the project triage rules.',
    });
    expect(names.filter(name => name === 'factory-triage')).toHaveLength(1);
    expect(names).toContain('factory-plan');
    expect(names).not.toContain('factory-review');
    await expect(source.readFile(path.join(mount, 'factory-review', 'SKILL.md'))).rejects.toThrow('ENOENT');
    expect(String(await source.readFile(path.join(mount, 'factory-plan', 'SKILL.md')))).toContain('# Factory Plan');
  });

  it('loads MastraFactory({ skills }) code skills ahead of folder, bundled, and repository skills', async () => {
    consumerRoot = await mkdtemp(path.join(tmpdir(), 'factory-code-skills-'));
    const folderRoot = path.join(consumerRoot, 'factory-skills');
    const repoSkills = path.join(consumerRoot, 'repo', '.mastracode', 'skills');
    for (const [root, name, body] of [
      [folderRoot, 'release-notes', 'Folder release notes.'],
      [folderRoot, 'release-notes/references', ''],
      [repoSkills, 'release-notes', 'Repository release notes.'],
    ] as const) {
      await mkdir(path.join(root, name), { recursive: true });
      if (body) {
        await writeFile(path.join(root, name, 'SKILL.md'), `---\nname: release-notes\ndescription: d\n---\n${body}\n`);
      }
    }
    await writeFile(path.join(folderRoot, 'release-notes', 'references', 'folder-only.md'), 'folder');
    const codeSkills = [
      createSkill({
        name: 'release-notes',
        description: 'Draft release notes',
        instructions: 'Code release notes.',
        references: { 'style.md': 'Use short bullets.', 'examples/minor.md': 'A minor release.' },
        scripts: { 'changelog.sh': 'git log --oneline' },
        assets: { 'template.md': '## Highlights' },
      }),
      createSkill({ name: 'factory-plan', description: 'Our plan', instructions: 'Our planning rules.' }),
    ];
    const source = new FactorySkillSource(
      new LocalSkillSource({ basePath: consumerRoot }),
      [repoSkills],
      folderRoot,
      async () => false,
      codeSkills,
    );
    const mount = path.resolve(path.parse(consumerRoot).root, '__mastracode_factory_skills__');
    const workspace = new Workspace({ skillSource: source, skills: [mount, repoSkills] });

    await expect(workspace.skills?.get('release-notes')).resolves.toMatchObject({
      instructions: 'Code release notes.',
      references: expect.arrayContaining(['style.md', 'examples/minor.md']),
      scripts: ['changelog.sh'],
      assets: ['template.md'],
    });
    await expect(workspace.skills?.getScript('release-notes', 'scripts/changelog.sh')).resolves.toBe(
      'git log --oneline',
    );
    await expect(workspace.skills?.getReference('release-notes', 'references/examples/minor.md')).resolves.toBe(
      'A minor release.',
    );
    await expect(workspace.skills?.get('factory-plan')).resolves.toMatchObject({ instructions: 'Our planning rules.' });
    // The code skill owns its directory: the folder copy's files never mix in.
    expect(await source.exists(path.join(mount, 'release-notes', 'references', 'folder-only.md'))).toBe(false);
    expect(String(await source.readFile(path.join(mount, 'release-notes', 'references', 'style.md')))).toBe(
      'Use short bullets.',
    );
    // The repository's same-named skill is hidden rather than colliding.
    expect((await source.readdir(repoSkills)).map(entry => entry.name)).not.toContain('release-notes');
    // Review-only skills stay hidden outside review sessions, code skills included.
    expect((await source.readdir(mount)).map(entry => entry.name)).not.toContain('factory-review');
  });

  it('runs MastraFactory({ skills }) file loaders only when a file is read', async () => {
    consumerRoot = await mkdtemp(path.join(tmpdir(), 'factory-code-skill-loaders-'));
    const guide = vi.fn(async () => 'Brand voice: confident and plain.');
    const source = new FactorySkillSource(
      new LocalSkillSource({ basePath: consumerRoot }),
      [],
      undefined,
      async () => false,
      [
        createSkill({
          name: 'brand',
          description: 'Use when producing on-brand material.',
          instructions: 'Follow the brand guide.',
          references: { 'guide.md': guide },
        }),
      ],
    );
    const mount = path.resolve(path.parse(consumerRoot).root, '__mastracode_factory_skills__');
    const workspace = new Workspace({ skillSource: source, skills: [mount] });

    await expect(workspace.skills?.get('brand')).resolves.toMatchObject({ references: ['guide.md'] });
    expect(guide).not.toHaveBeenCalled();

    await expect(workspace.skills?.getReference('brand', 'references/guide.md')).resolves.toBe(
      'Brand voice: confident and plain.',
    );
    expect(guide).toHaveBeenCalledTimes(1);
  });

  it('keeps development candidates ahead of build output in their existing order', async () => {
    consumerRoot = await mkdtemp(path.join(tmpdir(), 'factory-skills-precedence-'));
    const candidates = [
      path.join(consumerRoot, 'src', 'mastra', 'public', 'factory-skills'),
      path.join(consumerRoot, 'public', 'factory-skills'),
      path.join(consumerRoot, 'factory-skills'),
      path.join(consumerRoot, 'output', 'factory-skills'),
    ];
    for (const candidate of candidates) await mkdir(candidate, { recursive: true });
    for (const candidate of candidates) {
      expect(resolveLocalFactorySkillsPath(consumerRoot)).toBe(candidate);
      await rm(candidate, { recursive: true });
    }
    expect(resolveLocalFactorySkillsPath(consumerRoot)).toBeUndefined();
  });
});
