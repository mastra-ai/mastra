import { describe, it, expect, vi } from 'vitest';

import { createSkill, isInlineSkill } from './create-skill';

describe('createSkill', () => {
  it('creates a valid inline skill with minimal input', () => {
    const skill = createSkill({
      name: 'test-skill',
      description: 'A test skill for unit testing.',
      instructions: 'Follow these instructions carefully.',
    });

    expect(skill.__inline).toBe(true);
    expect(skill.name).toBe('test-skill');
    expect(skill.description).toBe('A test skill for unit testing.');
    expect(skill.instructions).toBe('Follow these instructions carefully.');
    expect(skill.path).toBe('inline/test-skill');
    expect(skill.source).toEqual({ type: 'local', projectPath: 'inline/test-skill' });
    expect(skill.references).toEqual([]);
    expect(skill.scripts).toEqual([]);
    expect(skill.assets).toEqual([]);
    expect(skill.__referenceContents).toEqual({});
    expect(skill.__scriptContents).toEqual({});
    expect(skill.__assetContents).toEqual({});
  });

  it('includes reference keys and contents', () => {
    const skill = createSkill({
      name: 'review-skill',
      description: 'Code review skill.',
      instructions: 'Review the code.',
      references: {
        'checklist.md': '# Review Checklist\n- Check correctness',
        'style.md': '# Style Guide\n- Use consistent naming',
      },
    });

    expect(skill.references).toEqual(['checklist.md', 'style.md']);
    expect(skill.__referenceContents).toEqual({
      'checklist.md': '# Review Checklist\n- Check correctness',
      'style.md': '# Style Guide\n- Use consistent naming',
    });
  });

  it('includes optional metadata fields', () => {
    const skill = createSkill({
      name: 'full-skill',
      description: 'A fully configured skill.',
      instructions: 'Instructions here.',
      license: 'MIT',
      compatibility: 'Node.js >= 18',
      'user-invocable': false,
      metadata: { category: 'testing', priority: 'high' },
    });

    expect(skill.license).toBe('MIT');
    expect(skill.compatibility).toBe('Node.js >= 18');
    expect(skill['user-invocable']).toBe(false);
    expect(skill.metadata).toEqual({ category: 'testing', priority: 'high' });
  });

  it.each([
    ['throws on invalid skill name', 'INVALID_NAME', 'Bad name.', 'Invalid skill "INVALID_NAME"'],
    ['throws on empty description', 'test-skill', '', 'Invalid skill "test-skill"'],
    ['throws on name with consecutive hyphens', 'bad--name', 'A test skill.', 'Invalid skill "bad--name"'],
  ] as const)('%s', (_title, name, description, expected) => {
    expect(() =>
      createSkill({
        name,
        description,
        instructions: 'Instructions.',
      }),
    ).toThrow(expected);
  });

  it('lists bundled scripts and assets', () => {
    const skill = createSkill({
      name: 'release',
      description: 'Publishes a release.',
      instructions: 'Publish.',
      scripts: { 'publish.sh': 'pnpm publish' },
      assets: { 'brand/logo.png': new Uint8Array([1, 2, 3]) },
    });

    expect(skill.scripts).toEqual(['publish.sh']);
    expect(skill.assets).toEqual(['brand/logo.png']);
  });

  it('accepts file loaders without running them', () => {
    const loader = vi.fn(async () => 'loaded');
    const skill = createSkill({
      name: 'brand',
      description: 'Use when producing on-brand material.',
      instructions: 'Follow the brand guide.',
      references: { 'guide.md': loader },
      scripts: { 'lint.sh': loader },
      assets: { 'logo.png': async () => new Uint8Array([1, 2, 3]) },
    });

    expect(skill.references).toEqual(['guide.md']);
    expect(skill.scripts).toEqual(['lint.sh']);
    expect(skill.assets).toEqual(['logo.png']);
    expect(loader).not.toHaveBeenCalled();
  });

  it.each([
    ['an absolute path', { references: { '/etc/passwd': 'x' } }, 'references: "/etc/passwd"'],
    ['a parent-directory segment', { scripts: { '../escape.sh': 'x' } }, 'scripts: "../escape.sh"'],
    ['an empty segment', { assets: { 'a//b.png': 'x' } }, 'assets: "a//b.png"'],
    ['a trailing slash', { references: { 'dir/': 'x' } }, 'references: "dir/"'],
    ['a backslash parent segment', { scripts: { '..\\escape.sh': 'x' } }, 'scripts: "..\\escape.sh"'],
    [
      'a drive-letter absolute path',
      { assets: { 'C:/logo.png': 'x' } },
      'assets: "C:/logo.png" must be a relative file path',
    ],
    ['a backslash separator', { references: { 'guides\\setup.md': 'x' } }, 'must use / to separate directories'],
    [
      'a path that is both a file and a directory',
      { references: { guides: 'x', 'guides/setup.md': 'y' } },
      'references: "guides" is both a file and a directory',
    ],
    [
      'a directory listed before the file of the same name',
      { assets: { 'brand/logo.png': 'y', brand: 'x' } },
      'assets: "brand" is both a file and a directory',
    ],
  ] as const)('rejects a bundled file key with %s', (_title, files, expected) => {
    expect(() => createSkill({ name: 'bad-files', description: 'Bad files.', instructions: 'x', ...files })).toThrow(
      expected,
    );
  });
});

describe('isInlineSkill', () => {
  it('returns true for inline skills', () => {
    const skill = createSkill({
      name: 'test-skill',
      description: 'A test skill.',
      instructions: 'Instructions.',
    });
    expect(isInlineSkill(skill)).toBe(true);
  });

  it('returns false for plain objects', () => {
    expect(isInlineSkill({ name: 'foo' })).toBe(false);
    expect(isInlineSkill(null)).toBe(false);
    expect(isInlineSkill(undefined)).toBe(false);
    expect(isInlineSkill('string')).toBe(false);
  });

  it('returns false for objects with __inline !== true', () => {
    expect(isInlineSkill({ __inline: false })).toBe(false);
    expect(isInlineSkill({ __inline: 'true' })).toBe(false);
  });
});
