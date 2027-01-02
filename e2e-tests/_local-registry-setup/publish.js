import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

// `pnpm -r publish` publishes one package at a time and has no concurrency setting
// (`--workspace-concurrency` is rejected for publish). The local registry does not need
// dependency order, so the same packages are published several at a time instead.
const PUBLISH_CONCURRENCY = 8;

export async function publishPackages(args, tag, monorepoDir, registry) {
  const filters = args.map(arg => arg.replace(/^--filter=(['"])(.*)\1$/, '--filter=$2'));

  // The packages `pnpm <filters> publish` would publish: the selected projects, minus private ones.
  const projects = JSON.parse(
    execFileSync('pnpm', [...filters, 'ls', '--depth', '-1', '--json'], {
      cwd: monorepoDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
  const queue = projects.filter(project => project.name && project.path && !project.private);
  console.log(`Publishing ${queue.length} packages, ${PUBLISH_CONCURRENCY} at a time`);

  // Each package is still published by `pnpm publish`, which rewrites workspace versions and packs
  // the same files as before. Any failure rejects, as the single `pnpm -r publish` call did.
  const publishArgs = ['publish', `--registry=${registry.toString()}`, '--no-git-checks', `--tag=${tag}`];
  await Promise.all(
    Array.from({ length: Math.min(PUBLISH_CONCURRENCY, queue.length) }, async () => {
      for (let project = queue.shift(); project; project = queue.shift()) {
        const { stdout, stderr } = await run('pnpm', publishArgs, {
          cwd: project.path,
          maxBuffer: 64 * 1024 * 1024,
        });
        process.stdout.write(stdout);
        process.stderr.write(stderr);
      }
    }),
  );
}
