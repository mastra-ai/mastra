import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { getPackages } from '@manypkg/get-packages';
import * as customResolve from 'resolve.exports';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const { packages } = await getPackages(resolve(__dirname, '..', '..'));

const zodPeerPackages = packages.filter(pkg => pkg.packageJson.peerDependencies?.zod);
const allowsZod3 = (range: string) => range.split('||').some(part => /^[\s^~>=]*3\b/.test(part));

// Neither can be imported by any project, whatever its zod version.
const ignored = [
  '@mastra/server', // The root entry point throws on purpose and names the subpaths to use.
  '@mastra/server-adapters-test-suite', // Only loads inside a Vitest run.
];

const entryPoints = zodPeerPackages
  .filter(pkg => !pkg.packageJson.private && allowsZod3(pkg.packageJson.peerDependencies!.zod!))
  .flatMap(({ dir, packageJson }) =>
    Object.entries((packageJson as { exports?: Record<string, unknown> }).exports ?? {})
      .filter(([path, target]) => target !== null && !path.includes('*') && !/\.(css|json)$/.test(path))
      .map(([path]) => ({
        name: packageJson.name + path.slice(1),
        file: resolve(dir, customResolve.exports(packageJson, path)![0]!),
      })),
  )
  .filter(({ name }) => !ignored.includes(name));

// Packages that allow zod 3 must not use zod 4 APIs from `zod` while they load: a project on zod 3 can't
// import them at all then. It broke @mastra/connect, and the Mastra CLI commands that load it.
describe.concurrent('entry points load with zod 3', () => {
  it.for(entryPoints)('$name', { timeout: 60_000 }, async ({ file }) => {
    const script = `await import(${JSON.stringify(pathToFileURL(file).href)}); process.exit(0);`;
    await expect(
      execFileAsync(
        process.execPath,
        ['--import', pathToFileURL(resolve(__dirname, 'zod-v3-loader.mjs')).href, '--input-type=module', '-e', script],
        { env: { ...process.env, ZOD_PEER_PACKAGE_DIRS: JSON.stringify(zodPeerPackages.map(pkg => pkg.dir)) } },
      ),
    ).resolves.toBeDefined();
  });
});
