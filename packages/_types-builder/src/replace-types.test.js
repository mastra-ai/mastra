import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyEdits,
  isRelativeSpecifier,
  replaceTypes,
  resolveDirectoryDeclaration,
  resolveRelativeDeclaration,
} from './replace-types.js';

let root;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'replace-types-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeFiles(files) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
}

const decl = 'export type T = string;';

describe('isRelativeSpecifier', () => {
  it.each(['.', '..', './a', '../a', './.hidden', '../../a/b'])('treats %s as relative', specifier => {
    expect(isRelativeSpecifier(specifier)).toBe(true);
  });

  it.each(['a', '@scope/a', '.hidden', '..a', '/abs', ''])('treats %s as non-relative', specifier => {
    expect(isRelativeSpecifier(specifier)).toBe(false);
  });
});

describe('applyEdits', () => {
  it('applies edits given in any order without shifting offsets', () => {
    const text = 'aa-bb-cc';
    const edits = [
      { start: 0, end: 2, text: 'A' },
      { start: 6, end: 8, text: 'CCCC' },
      { start: 3, end: 5, text: '' },
    ];
    expect(applyEdits(text, edits)).toBe('A--CCCC');
  });

  it('returns the text unchanged without edits', () => {
    expect(applyEdits('same', [])).toBe('same');
  });
});

describe('resolveDirectoryDeclaration', () => {
  it('falls back to index.d.ts without a package.json', async () => {
    await writeFiles({ 'dir/index.d.ts': decl });
    expect(await resolveDirectoryDeclaration(join(root, 'dir'))).toBe(join(root, 'dir/index.d.ts'));
  });

  it('prefers typings over types over main', async () => {
    await writeFiles({
      'dir/package.json': { typings: './a.d.ts', types: './b.d.ts', main: './c.js' },
      'dir/a.d.ts': decl,
      'dir/b.d.ts': decl,
      'dir/c.d.ts': decl,
      'dir/index.d.ts': decl,
    });
    expect(await resolveDirectoryDeclaration(join(root, 'dir'))).toBe(join(root, 'dir/a.d.ts'));
  });

  it('maps main .mjs/.cjs/.js targets to their declarations', async () => {
    await writeFiles({ 'dir/package.json': { main: './lib/entry.mjs' }, 'dir/lib/entry.d.mts': decl });
    expect(await resolveDirectoryDeclaration(join(root, 'dir'))).toBe(join(root, 'dir/lib/entry.d.mts'));
  });

  it('maps a .jsx main target to its .d.ts', async () => {
    await writeFiles({ 'dir/package.json': { main: './view.jsx' }, 'dir/view.d.ts': decl, 'dir/index.d.ts': decl });
    expect(await resolveDirectoryDeclaration(join(root, 'dir'))).toBe(join(root, 'dir/view.d.ts'));
  });

  it('only tries the first non-empty manifest field, then falls back to the index', async () => {
    await writeFiles({
      'dir/package.json': { types: './missing.d.ts', main: './entry.js' },
      'dir/entry.d.ts': decl,
      'dir/index.d.ts': decl,
    });
    expect(await resolveDirectoryDeclaration(join(root, 'dir'))).toBe(join(root, 'dir/index.d.ts'));

    await writeFiles({ 'empty/package.json': { types: '', main: './entry.js' }, 'empty/entry.d.ts': decl });
    expect(await resolveDirectoryDeclaration(join(root, 'empty'))).toBe(join(root, 'empty/entry.d.ts'));
  });

  it('resolves extensionless manifest targets as a file, then a directory', async () => {
    await writeFiles({ 'dir/package.json': { types: './lib' }, 'dir/lib/index.d.ts': decl });
    expect(await resolveDirectoryDeclaration(join(root, 'dir'))).toBe(join(root, 'dir/lib/index.d.ts'));

    await writeFiles({ 'dir/lib.d.ts': decl });
    expect(await resolveDirectoryDeclaration(join(root, 'dir'))).toBe(join(root, 'dir/lib.d.ts'));
  });

  it('ignores unreadable manifests and non-string fields', async () => {
    await writeFiles({ 'broken/package.json': '{ not json', 'broken/index.d.ts': decl });
    expect(await resolveDirectoryDeclaration(join(root, 'broken'))).toBe(join(root, 'broken/index.d.ts'));

    await writeFiles({ 'odd/package.json': { types: ['./a.d.ts'], main: 1 }, 'odd/index.d.ts': decl });
    expect(await resolveDirectoryDeclaration(join(root, 'odd'))).toBe(join(root, 'odd/index.d.ts'));
  });

  it('returns null when nothing resolves', async () => {
    await writeFiles({ 'empty/readme.md': '' });
    expect(await resolveDirectoryDeclaration(join(root, 'empty'))).toBeNull();
  });
});

describe('resolveRelativeDeclaration', () => {
  const from = () => join(root, 'src/file.d.ts');

  it('returns null for non-relative specifiers', async () => {
    expect(await resolveRelativeDeclaration('dep', from())).toBeNull();
  });

  it('resolves `.`, `..` and trailing slashes to directories only', async () => {
    await writeFiles({ 'src/index.d.ts': decl, 'index.d.ts': decl, 'src/sub/index.d.ts': decl, 'src/sub.d.ts': decl });
    expect(await resolveRelativeDeclaration('.', from())).toBe(join(root, 'src/index.d.ts'));
    expect(await resolveRelativeDeclaration('..', from())).toBe(join(root, 'index.d.ts'));
    expect(await resolveRelativeDeclaration('./sub/', from())).toBe(join(root, 'src/sub/index.d.ts'));
  });

  it('prefers a file over a directory of the same name', async () => {
    await writeFiles({ 'src/sub/index.d.ts': decl, 'src/sub.d.ts': decl });
    expect(await resolveRelativeDeclaration('./sub', from())).toBe(join(root, 'src/sub.d.ts'));
  });

  it('never resolves extensionless imports to .d.mts or .d.cts', async () => {
    await writeFiles({ 'src/a.d.mts': decl, 'src/b.d.cts': decl });
    expect(await resolveRelativeDeclaration('./a', from())).toBeNull();
    expect(await resolveRelativeDeclaration('./b', from())).toBeNull();
  });

  it('maps .js/.mjs/.cjs specifiers to declarations', async () => {
    await writeFiles({ 'src/a.d.ts': decl, 'src/b.d.mts': decl, 'src/c.d.cts': decl });
    expect(await resolveRelativeDeclaration('./a.js', from())).toBe(join(root, 'src/a.d.ts'));
    expect(await resolveRelativeDeclaration('./b.mjs', from())).toBe(join(root, 'src/b.d.mts'));
    expect(await resolveRelativeDeclaration('./c.cjs', from())).toBe(join(root, 'src/c.d.cts'));
  });

  it('prefers foo.bar.d.ts over a non-declaration foo.bar file', async () => {
    await writeFiles({ 'src/v1.0': 'not a declaration', 'src/v1.0.d.ts': decl });
    expect(await resolveRelativeDeclaration('./v1.0', from())).toBe(join(root, 'src/v1.0.d.ts'));
  });

  it('falls through a directory named like a candidate file', async () => {
    await writeFiles({ 'src/x.d.ts/placeholder': '', 'src/x/index.d.ts': decl });
    expect(await resolveRelativeDeclaration('./x', from())).toBe(join(root, 'src/x/index.d.ts'));
  });
});

describe('replaceTypes relative specifiers', () => {
  async function rewrite(code, files = {}) {
    await writeFiles({ ...files, 'dist/file.d.ts': code });
    await replaceTypes(join(root, 'dist/file.d.ts'), root, new Set());
    return readFile(join(root, 'dist/file.d.ts'), 'utf8');
  }

  it('rewrites static, export and inline import specifiers and keeps quote style', async () => {
    const out = await rewrite(
      [
        `import type { A } from "./a";`,
        `export * from '..';`,
        `export declare const x: import("./sub").T;`,
        `export declare const y: import('.').T;`,
      ].join('\n'),
      { 'dist/a.d.ts': decl, 'index.d.ts': decl, 'dist/sub/index.d.ts': decl, 'dist/index.d.ts': decl },
    );
    expect(out).toBe(
      [
        `import type { A } from "./a.js";`,
        `export * from '../index.js';`,
        `export declare const x: import("./sub/index.js").T;`,
        `export declare const y: import('./index.js').T;`,
      ].join('\n'),
    );
  });

  it('keeps the ./ prefix for dot-prefixed file names', async () => {
    const out = await rewrite(`export * from './.hidden';`, { 'dist/.hidden.d.ts': decl });
    expect(out).toBe(`export * from './.hidden.js';`);
  });

  it('maps .d.mts and .d.cts declarations to .mjs and .cjs', async () => {
    const out = await rewrite(`export * from './m/';\nexport * from './c';`, {
      'dist/m/package.json': { types: './entry.d.mts' },
      'dist/m/entry.d.mts': decl,
      'dist/c/package.json': { types: './entry.d.cts' },
      'dist/c/entry.d.cts': decl,
    });
    expect(out).toBe(`export * from './m/entry.mjs';\nexport * from './c/entry.cjs';`);
  });

  it('leaves comments, resolved, unresolvable and non-relative specifiers alone', async () => {
    const code = [
      `// import type { A } from './a';`,
      `export * from './a.js';`,
      `export * from './missing';`,
      `export * from 'dep';`,
    ].join('\n');
    const out = await rewrite(code, { 'dist/a.d.ts': decl });
    expect(out).toBe(code);
  });
});
