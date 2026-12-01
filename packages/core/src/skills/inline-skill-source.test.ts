import { describe, it, expect, beforeEach, vi } from 'vitest';

import { createSkill } from './create-skill';
import { InlineSkillSource } from './inline-skill-source';

describe('InlineSkillSource', () => {
  const reviewSkill = createSkill({
    name: 'code-review',
    description: 'Use when reviewing code.',
    instructions: '## Code Review\nCheck for correctness and style.',
    references: {
      'checklist.md': '# Checklist\n- Correctness\n- Style',
      'examples.md': '# Examples\nSee below...',
    },
  });

  const simpleSkill = createSkill({
    name: 'simple-skill',
    description: 'A simple skill.',
    instructions: 'Do the thing.',
  });

  let source: InlineSkillSource;

  beforeEach(() => {
    source = new InlineSkillSource([reviewSkill, simpleSkill]);
  });

  describe('exists', () => {
    it('returns true for skill root directory', async () => {
      expect(await source.exists('inline/code-review')).toBe(true);
      expect(await source.exists('inline/simple-skill')).toBe(true);
    });

    it.each([
      ['returns true for SKILL.md', 'inline/code-review/SKILL.md', true],
      ['returns true for references directory when skill has references', 'inline/code-review/references', true],
      ['returns false for references directory when skill has no references', 'inline/simple-skill/references', false],
      ['returns false for non-existent skills', 'inline/nonexistent', false],
      ['returns false for non-inline paths', './local/path', false],
      ['returns false for non-existent reference files', 'inline/code-review/references/nope.md', false],
    ] as const)('%s', async (_title, input, expected) => {
      expect(await source.exists(input)).toBe(expected);
    });

    it('returns true for specific reference files', async () => {
      expect(await source.exists('inline/code-review/references/checklist.md')).toBe(true);
      expect(await source.exists('inline/code-review/references/examples.md')).toBe(true);
    });
  });

  describe('stat', () => {
    it('returns directory stat for skill root', async () => {
      const stat = await source.stat('inline/code-review');
      expect(stat.name).toBe('code-review');
      expect(stat.type).toBe('directory');
    });

    it('returns file stat for SKILL.md', async () => {
      const stat = await source.stat('inline/code-review/SKILL.md');
      expect(stat.name).toBe('SKILL.md');
      expect(stat.type).toBe('file');
      expect(stat.mimeType).toBe('text/markdown');
      expect(stat.size).toBeGreaterThan(0);
    });

    it('returns directory stat for references/', async () => {
      const stat = await source.stat('inline/code-review/references');
      expect(stat.name).toBe('references');
      expect(stat.type).toBe('directory');
    });

    it('throws ENOENT for non-existent paths', async () => {
      await expect(source.stat('inline/nonexistent')).rejects.toThrow('ENOENT');
    });
  });

  describe('readFile', () => {
    it('reads SKILL.md with frontmatter and instructions', async () => {
      const content = await source.readFile('inline/code-review/SKILL.md');
      const text = typeof content === 'string' ? content : content.toString('utf-8');

      // Should contain frontmatter with name and description
      expect(text).toContain('name: code-review');
      expect(text).toContain('description: Use when reviewing code.');
      // Should contain instructions as the body
      expect(text).toContain('## Code Review');
      expect(text).toContain('Check for correctness and style.');
    });

    it('reads reference files', async () => {
      const content = await source.readFile('inline/code-review/references/checklist.md');
      expect(content).toBe('# Checklist\n- Correctness\n- Style');
    });

    it('throws ENOENT for non-existent files', async () => {
      await expect(source.readFile('inline/code-review/nope.txt')).rejects.toThrow('ENOENT');
    });

    it('throws ENOENT for non-existent reference files', async () => {
      await expect(source.readFile('inline/code-review/references/nope.md')).rejects.toThrow('ENOENT');
    });
  });

  describe('readdir', () => {
    it('lists entries in skill root directory', async () => {
      const entries = await source.readdir('inline/code-review');
      expect(entries).toEqual(
        expect.arrayContaining([
          { name: 'SKILL.md', type: 'file' },
          { name: 'references', type: 'directory' },
        ]),
      );
    });

    it('lists entries in skill root without references when none exist', async () => {
      const entries = await source.readdir('inline/simple-skill');
      expect(entries).toEqual([{ name: 'SKILL.md', type: 'file' }]);
    });

    it('lists reference files', async () => {
      const entries = await source.readdir('inline/code-review/references');
      expect(entries).toEqual(
        expect.arrayContaining([
          { name: 'checklist.md', type: 'file' },
          { name: 'examples.md', type: 'file' },
        ]),
      );
    });

    it('returns empty for non-existent skill', async () => {
      const entries = await source.readdir('inline/nonexistent');
      expect(entries).toEqual([]);
    });
  });

  it('serves a skill object from a version before scripts and assets', async () => {
    // Objects built by an earlier createSkill() carry only `__referenceContents`.
    const {
      __scriptContents: _scripts,
      __assetContents: _assets,
      ...previous
    } = createSkill({
      name: 'previous',
      description: 'From an earlier version.',
      instructions: 'Old instructions.',
      references: { 'notes.md': 'Old notes.' },
    });
    const previousSource = new InlineSkillSource([previous]);

    expect(await previousSource.readdir('inline/previous')).toEqual([
      { name: 'references', type: 'directory' },
      { name: 'SKILL.md', type: 'file' },
    ]);
    expect(await previousSource.readFile('inline/previous/references/notes.md')).toBe('Old notes.');
    expect(await previousSource.exists('inline/previous/scripts')).toBe(false);
  });

  describe('scripts, assets, and nested paths', () => {
    const logo = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    const releaseSource = new InlineSkillSource([
      createSkill({
        name: 'release',
        description: 'Publishes a release.',
        instructions: 'Publish.',
        references: { 'checks/preflight.md': '# Preflight', 'notes.md': '# Notes' },
        scripts: { 'publish.sh': '#!/bin/sh\npnpm publish' },
        assets: { 'brand/logo.png': logo },
      }),
    ]);

    it('lists each subdirectory level like a real skill folder', async () => {
      expect(await releaseSource.readdir('inline/release')).toEqual(
        expect.arrayContaining([
          { name: 'SKILL.md', type: 'file' },
          { name: 'references', type: 'directory' },
          { name: 'scripts', type: 'directory' },
          { name: 'assets', type: 'directory' },
        ]),
      );
      expect(await releaseSource.readdir('inline/release/references')).toEqual(
        expect.arrayContaining([
          { name: 'checks', type: 'directory' },
          { name: 'notes.md', type: 'file' },
        ]),
      );
      expect(await releaseSource.readdir('inline/release/references/checks')).toEqual([
        { name: 'preflight.md', type: 'file' },
      ]);
      expect(await releaseSource.readdir('inline/release/assets/brand')).toEqual([{ name: 'logo.png', type: 'file' }]);
    });

    it('stats bundled files with their byte size', async () => {
      expect(await releaseSource.stat('inline/release/assets/brand/logo.png')).toMatchObject({
        name: 'logo.png',
        type: 'file',
        size: logo.byteLength,
      });
      expect(await releaseSource.stat('inline/release/references/checks')).toMatchObject({
        name: 'checks',
        type: 'directory',
      });
    });

    it('reads scripts as text and binary assets as the original bytes', async () => {
      expect(await releaseSource.readFile('inline/release/scripts/publish.sh')).toBe('#!/bin/sh\npnpm publish');
      const asset = await releaseSource.readFile('inline/release/assets/brand/logo.png');
      expect(Buffer.isBuffer(asset)).toBe(true);
      expect([...(asset as Buffer)]).toEqual([...logo]);
    });

    it('does not serve a directory as a file', async () => {
      await expect(releaseSource.readFile('inline/release/references/checks')).rejects.toThrow('ENOENT');
    });
  });

  describe('file loaders', () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);

    function brandSource(files: { guide?: () => unknown; logo?: () => unknown; lint?: () => unknown } = {}) {
      const guide = vi.fn(files.guide ?? (() => '# Brand guide'));
      const logo = vi.fn(files.logo ?? (async () => bytes));
      const lint = vi.fn(files.lint ?? (() => '#!/bin/sh\nlint'));
      const source = new InlineSkillSource([
        createSkill({
          name: 'brand',
          description: 'Use when producing on-brand material.',
          instructions: 'Follow the brand guide.',
          references: { 'guide.md': guide as () => string },
          scripts: { 'lint.sh': lint as () => string },
          assets: { 'logo.png': logo as () => Promise<Uint8Array>, 'inline.txt': 'inline' },
        }),
      ]);
      return { source, guide, logo, lint };
    }

    it('lists, stats, and checks loader-backed files without running the loaders', async () => {
      const { source, guide, logo, lint } = brandSource();

      expect(await source.readdir('inline/brand/assets')).toEqual(
        expect.arrayContaining([
          { name: 'logo.png', type: 'file' },
          { name: 'inline.txt', type: 'file' },
        ]),
      );
      expect(await source.exists('inline/brand/references/guide.md')).toBe(true);
      expect(await source.stat('inline/brand/assets/logo.png')).toMatchObject({
        name: 'logo.png',
        type: 'file',
        size: 0,
      });
      expect(source.isDeferred('inline/brand/assets/logo.png')).toBe(true);
      expect(source.isDeferred('inline/brand/assets/inline.txt')).toBe(false);
      expect(source.isDeferred('inline/brand/SKILL.md')).toBe(false);
      expect(source.isDeferred('inline/brand/assets/missing.png')).toBe(false);

      expect(guide).not.toHaveBeenCalled();
      expect(logo).not.toHaveBeenCalled();
      expect(lint).not.toHaveBeenCalled();
    });

    it('runs the loader on every read without caching', async () => {
      const { source, guide, lint } = brandSource();

      expect(await source.readFile('inline/brand/references/guide.md')).toBe('# Brand guide');
      expect(await source.readFile('inline/brand/references/guide.md')).toBe('# Brand guide');
      expect(guide).toHaveBeenCalledTimes(2);
      expect(lint).not.toHaveBeenCalled();
    });

    it('returns bytes from an async loader as a Buffer', async () => {
      const { source, logo } = brandSource();

      const asset = await source.readFile('inline/brand/assets/logo.png');
      expect(Buffer.isBuffer(asset)).toBe(true);
      expect([...(asset as Buffer)]).toEqual([...bytes]);
      expect(logo).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        'rejects',
        async () => {
          throw new Error('storage offline');
        },
      ],
      [
        'throws synchronously',
        () => {
          throw new Error('storage offline');
        },
      ],
    ])('reports a loader that %s as a read error naming the file', async (_label, loader) => {
      const { source } = brandSource({ logo: loader });

      const error = await source.readFile('inline/brand/assets/logo.png').catch(e => e);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('Failed to load skill file inline/brand/assets/logo.png: storage offline');
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.cause.message).toBe('storage offline');
    });

    it('rejects a loader result that is not text or bytes', async () => {
      const { source } = brandSource({ guide: () => 42 });

      await expect(source.readFile('inline/brand/references/guide.md')).rejects.toThrow(
        'Skill file loader for inline/brand/references/guide.md returned number; expected string or Uint8Array',
      );
    });
  });
});
