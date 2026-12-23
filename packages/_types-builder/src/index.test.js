import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { generateTypes } from './index.js';

const tscBin = join(dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin', 'tsc');

async function writeFiles(root, files) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
}

describe('generateTypes', () => {
  let root;

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // Both versions of `dep` used to be copied to `dist/_types/dep`, so one overwrote the other, and the alias copy
  // was skipped while imports still pointed at it. Consumers silently got `any` under skipLibCheck. (#28732)
  it('keeps each bundled version and npm alias resolvable for consumers', async () => {
    root = await mkdtemp(join(tmpdir(), 'types-builder-'));
    await writeFiles(root, {
      'package.json': { name: 'fixture', version: '1.0.0', type: 'module' },
      'tsconfig.build.json': {
        compilerOptions: {
          module: 'nodenext',
          moduleResolution: 'nodenext',
          declaration: true,
          emitDeclarationOnly: true,
          outDir: 'dist',
          rootDir: 'src',
          types: [],
        },
        include: ['src'],
      },
      'src/index.ts': [
        "import type { V1 } from 'dep';",
        "import type { O } from 'other';",
        "import type { V2 } from 'dep-v2';",
        'export type All = [V1, O, V2];',
      ].join('\n'),
      'store/dep@1/node_modules/dep/package.json': { name: 'dep', version: '1.0.0', types: 'dist/index.d.ts' },
      'store/dep@1/node_modules/dep/dist/index.d.ts': 'export type V1 = 1;',
      'store/dep@2/node_modules/dep/package.json': { name: 'dep', version: '2.0.0', types: 'dist/index.d.ts' },
      'store/dep@2/node_modules/dep/dist/index.d.ts': 'export type V2 = 2;',
      'store/other@1/node_modules/other/package.json': { name: 'other', version: '1.0.0', types: 'dist/index.d.ts' },
      'store/other@1/node_modules/other/dist/index.d.ts': "import type { V2 } from 'dep';\nexport type O = V2;",
      'consumer/tsconfig.json': {
        compilerOptions: { module: 'nodenext', strict: true, noEmit: true, skipLibCheck: true, types: [] },
        files: ['check.ts'],
      },
      'consumer/check.ts': [
        "import type { All } from '../dist/index.js';",
        'export const ok: All = [1, 2, 2];',
        '// @ts-expect-error',
        'export const wrongV1: All = [2, 2, 2];',
        '// @ts-expect-error',
        'export const wrongNested: All = [1, 1, 2];',
        '// @ts-expect-error',
        'export const wrongAlias: All = [1, 2, 1];',
      ].join('\n'),
    });
    // pnpm layout: `other` sees dep@2 as a sibling, and the npm alias `"dep-v2": "npm:dep@2.0.0"` links to that
    // same directory.
    for (const [target, link] of [
      ['store/dep@1/node_modules/dep', 'node_modules/dep'],
      ['store/other@1/node_modules/other', 'node_modules/other'],
      ['store/dep@2/node_modules/dep', 'node_modules/dep-v2'],
      ['store/dep@2/node_modules/dep', 'store/other@1/node_modules/dep'],
    ]) {
      await mkdir(dirname(join(root, link)), { recursive: true });
      await symlink(join(root, target), join(root, link), 'dir');
    }

    await generateTypes(root, new Set(['dep', 'other', 'dep-v2']));

    const result = await promisify(execFile)(process.execPath, [tscBin, '-p', 'consumer/tsconfig.json'], {
      cwd: root,
    }).catch(error => error);
    expect({ exitCode: result.code ?? 0, stdout: result.stdout, stderr: result.stderr }).toEqual({
      exitCode: 0,
      stdout: '',
      stderr: '',
    });
  }, 60_000);

  // NodeNext can't resolve directory specifiers such as `'..'` or `import("./sub")`, so consumers silently got `any`
  // under skipLibCheck. Covers own and bundled declarations, static imports and inferred inline import types. (#33178)
  it('rewrites relative directory specifiers so NodeNext consumers keep the types', async () => {
    root = await mkdtemp(join(tmpdir(), 'types-builder-'));
    await writeFiles(root, {
      'package.json': { name: 'fixture', version: '1.0.0', type: 'module' },
      'tsconfig.build.json': {
        compilerOptions: {
          module: 'esnext',
          moduleResolution: 'bundler',
          declaration: true,
          emitDeclarationOnly: true,
          outDir: 'dist',
          rootDir: 'src',
          types: [],
        },
        include: ['src'],
      },
      'src/index.ts': [
        "export type { Root } from './root';",
        "export { createRoot } from './root';",
        "export * from './sub';",
        "export * from './bundled';",
        "export * from './.hidden';",
        "export * from './v1.0';",
      ].join('\n'),
      'src/root.ts': 'export interface Root { id: string }\nexport function createRoot(): Root { return { id: "r" }; }',
      // Both a file and a directory named `sub`-like: TypeScript prefers the file, and so must the rewrite.
      'src/shadow.ts': 'export type Shadow = { shadow: true };',
      'src/shadow/index.ts': 'export type Shadow = { directory: true };',
      'src/sub/index.ts': ["export * from './types';", "export * from './static';", "export * from './inline';"].join(
        '\n',
      ),
      'src/sub/types.ts':
        "import type { Shadow } from '../shadow';\nexport type SubType = { sub: number; shadow: Shadow };",
      'src/sub/static.ts': [
        "import type { Root } from '..';",
        "import type { SubType } from '.';",
        'export interface Holder { root: Root; sub: SubType }',
      ].join('\n'),
      'src/sub/inline.ts': [
        "import { createRoot } from '../root';",
        'export const inferredRoot = () => createRoot();',
      ].join('\n'),
      // A dot-prefixed file must stay relative, and a directory named like a file must resolve to its index.
      'src/.hidden.ts': 'export type Hidden = { hidden: string };',
      'src/v1.0/index.ts': 'export type Versioned = { version: string };',
      'src/sub/reexport.ts': "export * from './types';",
      'src/bundled.ts': [
        "import type { Session } from 'dep/session';",
        'export type BundledSession = Session;',
        "export type { Dotted, Mixed, Manifest, Typings, Main, Jsx, Fallback } from 'dep/session';",
      ].join('\n'),
      'node_modules/dep/package.json': {
        name: 'dep',
        version: '1.0.0',
        type: 'module',
        exports: {
          '.': { types: './dist/index.d.ts' },
          './session': { types: './dist/session/index.d.ts' },
          './package.json': './package.json',
        },
      },
      'node_modules/dep/dist/index.d.ts': 'export interface Session { id: string }',
      'node_modules/dep/dist/session/index.d.ts': [
        "import type { Session } from '..';",
        'export type { Session };',
        "export type { Dotted } from '../dotted.v2';",
        "export type { Mixed } from '../mixed';",
        "export type { Manifest } from '../manifest';",
        "export type { Typings } from '../typings';",
        "export type { Main } from '../main';",
        "export type { Jsx } from '../jsx';",
        "export type { Fallback } from '../fallback';",
      ].join('\n'),
      // Resolve like TypeScript: a declaration beats a same-named non-declaration file, extensionless imports skip
      // `.d.mts`, and a directory's package.json `types` beats its index.
      'node_modules/dep/dist/dotted.v2': 'not a declaration',
      'node_modules/dep/dist/dotted.v2.d.ts': 'export type Dotted = { dotted: string };',
      'node_modules/dep/dist/mixed.d.mts': 'export type Mixed = { fromMts: string };',
      'node_modules/dep/dist/mixed/index.d.ts': 'export type Mixed = { fromIndex: string };',
      'node_modules/dep/dist/manifest/package.json': { types: './types' },
      'node_modules/dep/dist/manifest/types.d.ts': 'export type Manifest = { fromTypes: string };',
      'node_modules/dep/dist/manifest/index.d.ts': 'export type Manifest = { fromIndex: string };',
      'node_modules/dep/dist/typings/package.json': { typings: './typings.d.ts', types: './types.d.ts' },
      'node_modules/dep/dist/typings/typings.d.ts': 'export type Typings = { fromTypings: string };',
      'node_modules/dep/dist/typings/types.d.ts': 'export type Typings = { fromTypes: string };',
      'node_modules/dep/dist/main/package.json': { main: './lib/entry.js' },
      'node_modules/dep/dist/main/lib/entry.d.ts': 'export type Main = { fromMain: string };',
      'node_modules/dep/dist/main/index.d.ts': 'export type Main = { fromIndex: string };',
      // A `.jsx` main maps to its `.d.ts`; a first field that does not resolve falls back to the index, not `main`.
      'node_modules/dep/dist/jsx/package.json': { main: './view.jsx' },
      'node_modules/dep/dist/jsx/view.d.ts': 'export type Jsx = { fromView: string };',
      'node_modules/dep/dist/jsx/index.d.ts': 'export type Jsx = { fromIndex: string };',
      'node_modules/dep/dist/fallback/package.json': { types: './missing.d.ts', main: './entry.js' },
      'node_modules/dep/dist/fallback/entry.d.ts': 'export type Fallback = { fromEntry: string };',
      'node_modules/dep/dist/fallback/index.d.ts': 'export type Fallback = { fromIndex: string };',
      'consumer/tsconfig.json': {
        compilerOptions: { module: 'nodenext', strict: true, noEmit: true, skipLibCheck: true, types: [] },
        files: ['check.ts'],
      },
      'consumer/check.ts': [
        "import type { BundledSession, Dotted, Hidden, Holder, inferredRoot, Jsx, Fallback, Main, Manifest, Mixed, Typings, Versioned } from '../dist/index.js';",
        'declare const dotted: Dotted;',
        'declare const mixed: Mixed;',
        'declare const manifest: Manifest;',
        'declare const typings: Typings;',
        'declare const main: Main;',
        'declare const jsx: Jsx;',
        'declare const fallback: Fallback;',
        'export const manifestOk: [string, string] = [jsx.fromView, fallback.fromIndex];',
        '// @ts-expect-error bundled package.json .jsx main import must not degrade to any',
        'export const wrongJsx: number = jsx.fromView;',
        '// @ts-expect-error bundled package.json fallback import must not degrade to any',
        'export const wrongFallback: number = fallback.fromIndex;',
        'export const bundledOk: [string, string, string, string, string] = [',
        '  dotted.dotted, mixed.fromIndex, manifest.fromTypes, typings.fromTypings, main.fromMain,',
        '];',
        '// @ts-expect-error bundled package.json typings import must not degrade to any',
        'export const wrongTypings: number = typings.fromTypings;',
        '// @ts-expect-error bundled package.json main import must not degrade to any',
        'export const wrongMain: number = main.fromMain;',
        '// @ts-expect-error bundled dotted import must not degrade to any',
        'export const wrongDotted: number = dotted.dotted;',
        '// @ts-expect-error bundled directory import must not degrade to any',
        'export const wrongMixed: number = mixed.fromIndex;',
        '// @ts-expect-error bundled package.json types import must not degrade to any',
        'export const wrongManifest: number = manifest.fromTypes;',
        'declare const hidden: Hidden;',
        'declare const versioned: Versioned;',
        "import type { SubType } from '../dist/sub/reexport.js';",
        'declare const holder: Holder;',
        'declare const session: BundledSession;',
        'declare const makeRoot: typeof inferredRoot;',
        'declare const subType: SubType;',
        'export const ok: [string, number, string, string, true] = [',
        '  holder.root.id,',
        '  holder.sub.sub,',
        '  session.id,',
        '  makeRoot().id,',
        '  subType.shadow.shadow,',
        '];',
        '// @ts-expect-error static `..` import must not degrade to any',
        'export const wrongRoot: number = holder.root.id;',
        '// @ts-expect-error static `.` import must not degrade to any',
        'export const wrongSub: string = holder.sub.sub;',
        '// @ts-expect-error bundled `..` import must not degrade to any',
        'export const wrongSession: number = session.id;',
        '// @ts-expect-error dot-prefixed file import must not degrade to any',
        'export const wrongHidden: number = hidden.hidden;',
        '// @ts-expect-error directory named like a file must not degrade to any',
        'export const wrongVersioned: number = versioned.version;',
        '// @ts-expect-error inferred inline import type must not degrade to any',
        'export const wrongInline: number = makeRoot().id;',
      ].join('\n'),
    });

    await generateTypes(root, new Set(['dep']));

    const result = await promisify(execFile)(process.execPath, [tscBin, '-p', 'consumer/tsconfig.json'], {
      cwd: root,
    }).catch(error => error);
    expect({ exitCode: result.code ?? 0, stdout: result.stdout, stderr: result.stderr }).toEqual({
      exitCode: 0,
      stdout: '',
      stderr: '',
    });
  }, 60_000);
});
