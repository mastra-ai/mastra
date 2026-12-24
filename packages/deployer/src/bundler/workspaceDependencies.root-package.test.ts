import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getWorkspaceInformation } from './workspaceDependencies';

const { findWorkspacesSpy } = vi.hoisted(() => ({ findWorkspacesSpy: vi.fn() }));

vi.mock('@internal/find-workspaces', async importOriginal => {
  const actual = await importOriginal<typeof import('@internal/find-workspaces')>();
  findWorkspacesSpy.mockImplementation(actual.findWorkspaces);
  return { ...actual, findWorkspaces: findWorkspacesSpy };
});

let root: string;

async function writePackage(dir: string, pkg: Record<string, unknown>) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify(pkg));
}

function toPosix(path: string) {
  return path.split('\\').join('/');
}

beforeEach(async () => {
  findWorkspacesSpy.mockClear();
  root = await mkdtemp(join(tmpdir(), 'mastra-root-package-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('getWorkspaceInformation when the app is the workspace root package', () => {
  it('treats a root app declared as a workspace member as a workspace package', async () => {
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "."\n  - "packages/*"\n');
    await writePackage(root, {
      name: 'app',
      version: '0.1.0',
      dependencies: { '@scope/shared': 'workspace:*' },
    });
    await writePackage(join(root, 'packages', 'shared'), { name: '@scope/shared', version: '0.1.0' });

    const info = await getWorkspaceInformation({
      dir: root,
      mastraEntryFile: join(root, 'src', 'mastra', 'index.ts'),
    });

    expect(info.isWorkspacePackage).toBe(true);
    expect(info.workspaceRoot).toBe(toPosix(root));
    expect(info.workspaceMap.get('@scope/shared')).toEqual({
      location: toPosix(join(root, 'packages', 'shared')),
      dependencies: undefined,
      version: '0.1.0',
      exports: undefined,
    });
  });

  it('does not treat a root app as a workspace package when no glob includes it', async () => {
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    await writePackage(root, { name: 'app', version: '0.1.0' });
    await writePackage(join(root, 'packages', 'shared'), { name: '@scope/shared', version: '0.1.0' });

    const info = await getWorkspaceInformation({
      dir: root,
      mastraEntryFile: join(root, 'src', 'mastra', 'index.ts'),
    });

    expect(info.isWorkspacePackage).toBe(false);
    expect(info.workspaceRoot).toBeUndefined();
    expect(info.workspaceMap.size).toBe(0);
  });

  it('treats an undeclared root app that depends on a workspace package as a workspace package (#33451)', async () => {
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    await writePackage(root, {
      name: 'app',
      version: '0.1.0',
      dependencies: { '@scope/shared': 'workspace:*' },
    });
    await writePackage(join(root, 'packages', 'shared'), { name: '@scope/shared', version: '0.1.0' });

    const info = await getWorkspaceInformation({
      dir: root,
      mastraEntryFile: join(root, 'src', 'mastra', 'index.ts'),
    });

    expect(info.isWorkspacePackage).toBe(true);
    expect(info.workspaceRoot).toBe(toPosix(root));
    expect(info.workspaceMap.has('@scope/shared')).toBe(true);
  });

  it.each([
    ['settings only', 'nodeLinker: hoisted\n'],
    ['a recursive glob', 'packages:\n  - "**"\n'],
  ])('does not search the project when the root app only uses installed packages: %s (#32301)', async (_name, yaml) => {
    await writeFile(join(root, 'pnpm-workspace.yaml'), yaml);
    await writePackage(root, { name: 'app', version: '0.1.0', dependencies: { installed: '^1.0.0' } });
    await writePackage(join(root, 'node_modules', 'installed'), { name: 'installed', version: '1.0.0' });
    await writePackage(join(root, 'data', 'nested'), { name: 'nested', version: '1.0.0' });

    const info = await getWorkspaceInformation({
      dir: root,
      mastraEntryFile: join(root, 'src', 'mastra', 'index.ts'),
    });

    expect(info).toEqual({ workspaceMap: new Map(), workspaceRoot: undefined, isWorkspacePackage: false });
    expect(findWorkspacesSpy).not.toHaveBeenCalled();
  });

  it.each(['linked', 'not installed'])(
    'still finds a workspace package the root app depends on by version: %s (#32301)',
    async state => {
      await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "**"\n');
      await writePackage(root, { name: 'app', version: '0.1.0', dependencies: { shared: '^0.1.0' } });
      await writePackage(join(root, 'packages', 'shared'), { name: 'shared', version: '0.1.0' });
      if (state === 'linked') {
        await mkdir(join(root, 'node_modules'));
        await symlink(join(root, 'packages', 'shared'), join(root, 'node_modules', 'shared'), 'junction');
      }

      const info = await getWorkspaceInformation({
        dir: root,
        mastraEntryFile: join(root, 'src', 'mastra', 'index.ts'),
      });

      expect(info.isWorkspacePackage).toBe(true);
      expect(info.workspaceMap.has('shared')).toBe(true);
    },
  );

  it('finds a linked workspace package when the project itself is inside node_modules (#32301)', async () => {
    const project = join(root, 'node_modules', 'project');
    await writePackage(project, { name: 'app', version: '0.1.0', dependencies: { shared: '^0.1.0' } });
    await writeFile(join(project, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    await writePackage(join(project, 'packages', 'shared'), { name: 'shared', version: '0.1.0' });
    await mkdir(join(project, 'node_modules'));
    await symlink(join(project, 'packages', 'shared'), join(project, 'node_modules', 'shared'), 'junction');

    const info = await getWorkspaceInformation({
      dir: project,
      mastraEntryFile: join(project, 'src', 'mastra', 'index.ts'),
    });

    expect(info.isWorkspacePackage).toBe(true);
    expect(info.workspaceMap.has('shared')).toBe(true);
  });
});
