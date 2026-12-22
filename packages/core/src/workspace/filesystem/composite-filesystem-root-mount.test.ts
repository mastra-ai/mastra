import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CompositeFilesystem } from './composite-filesystem';
import { LocalFilesystem } from './local-filesystem';

describe('CompositeFilesystem with a mount at / (#33181)', () => {
  let dir: string;
  let project: string;
  let scratch: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'composite-root-'));
    project = join(dir, 'project');
    scratch = join(dir, 'scratch');
    await mkdir(join(project, 'src'), { recursive: true });
    await mkdir(scratch);
    await writeFile(join(project, 'a.txt'), 'project');
    await writeFile(join(project, 'src', 'b.txt'), 'nested');
    await writeFile(join(scratch, 'x.txt'), 'scratch');
  });

  afterEach(() => rm(dir, { recursive: true, force: true }));

  const create = (root: string, other = '/scratch') =>
    new CompositeFilesystem({
      mounts: {
        [root]: new LocalFilesystem({ basePath: project }),
        [other]: new LocalFilesystem({ basePath: scratch }),
      },
    });

  it.each(['/', '.', ''])('serves files no other mount claims from a mount at "%s"', async root => {
    const fs = create(root);

    expect(String(await fs.readFile('a.txt'))).toBe('project');
    expect(String(await fs.readFile('/src/b.txt'))).toBe('nested');
    expect(String(await fs.readFile('/scratch/x.txt'))).toBe('scratch');
    expect(fs.getMountPathForPath('/scratchpad')).toBe('/');
    expect(await fs.exists('/missing.txt')).toBe(false);

    await fs.writeFile('/new.txt', 'new');
    expect(await readFile(join(project, 'new.txt'), 'utf8')).toBe('new');
  });

  it('lists other mounts next to the root files', async () => {
    await mkdir(join(project, 'scratch'));
    const entries = await create('/').readdir('/');

    expect(entries.map(entry => entry.name).sort()).toEqual(['a.txt', 'scratch', 'src']);
    expect(entries.find(entry => entry.name === 'scratch')?.mount?.provider).toBe('local');
  });

  it('lists the parent directory of a deeper mount', async () => {
    const names = async (path: string) => (await create('/', '/src/data').readdir(path)).map(entry => entry.name);
    expect((await names('/src')).sort()).toEqual(['b.txt', 'data']);

    // The parent exists only because of the mount.
    expect((await create('/', '/virtual/data').readdir('/virtual')).map(entry => entry.name)).toEqual(['data']);
  });

  it('lists a mount parent when the root has a file with that name', async () => {
    await writeFile(join(project, 'virtual'), 'file');
    const entries = await create('/', '/virtual/data').readdir('/virtual');
    expect(entries.map(entry => entry.name)).toEqual(['data']);
  });

  it('still reports a missing directory', async () => {
    await expect(create('/').readdir('/missing')).rejects.toThrow();
  });
});
