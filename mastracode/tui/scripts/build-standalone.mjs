#!/usr/bin/env node
// Experimental: compiles Mastra Code into a standalone executable with Bun's
// ahead-of-time compiler. Builds for the host only (macOS or Linux): the
// executable embeds the host's native modules.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
const bun = process.env.BUN ?? 'bun';
const outDir = join(packageDir, 'dist-standalone');
const outfile = join(outDir, 'mastracode');

if (process.platform !== 'darwin' && process.platform !== 'linux') {
  console.error(`build:standalone supports macOS and Linux; found ${process.platform}.`);
  process.exit(1);
}

/** Follows a dependency chain through pnpm's symlinked node_modules. */
function resolvePackageDir(fromDir, ...names) {
  let dir = realpathSync(fromDir);
  for (const name of names) {
    let found;
    for (let parent = dir; !found; parent = dirname(parent)) {
      const candidate = join(parent, 'node_modules', name);
      if (existsSync(candidate)) found = realpathSync(candidate);
      else if (parent === dirname(parent)) return undefined;
    }
    dir = found;
  }
  return dir;
}

const help = spawnSync(bun, ['build', '--help'], { encoding: 'utf8' });
const version = spawnSync(bun, ['--version'], { encoding: 'utf8' }).stdout?.trim();
if (help.error || !`${help.stdout}${help.stderr}`.includes('--aot')) {
  console.error(
    `build:standalone needs a Bun with \`bun build --aot\` (1.5.0 canary or newer); found ${version ? `Bun ${version}` : `no Bun at "${bun}"`}.\n` +
      'Point the BUN environment variable at a newer bun executable.',
  );
  process.exit(1);
}

// DuckDB's binding links against a shared library it expects beside itself, so
// it cannot be embedded. Both files ship in `duckdb/` next to the executable
// and tsconfig.standalone.json swaps the binding loader for one that reads them.
const isMusl = process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime;
const duckdbBinding = `@duckdb/node-bindings-${process.platform}-${process.arch}${isMusl ? '-musl' : ''}`;
const duckdbBindingDir = resolvePackageDir(
  packageDir,
  '@mastra/code-sdk',
  '@mastra/duckdb',
  '@duckdb/node-api',
  '@duckdb/node-bindings',
  duckdbBinding,
);
if (!duckdbBindingDir) {
  console.error(`build:standalone could not find ${duckdbBinding}; run pnpm install on this machine first.`);
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(outDir, 'duckdb'), { recursive: true });
for (const file of readdirSync(duckdbBindingDir)) {
  if (/\.(node|so|dylib)$/.test(file)) copyFileSync(join(duckdbBindingDir, file), join(outDir, 'duckdb', file));
}

// The macOS speech recognizer is compiled from these sources on first use.
if (process.platform === 'darwin') {
  mkdirSync(join(outDir, 'native'));
  for (const asset of ['macos-stt.swift', 'macos-stt.plist']) {
    copyFileSync(join(packageDir, 'src', 'tui', 'voice', 'native', asset), join(outDir, 'native', asset));
  }
}

const result = spawnSync(
  bun,
  [
    'build',
    '--compile',
    '--aot',
    'src/main.ts',
    '--tsconfig-override',
    'tsconfig.standalone.json',
    '--define',
    `MASTRACODE_VERSION=${JSON.stringify(pkg.version)}`,
    // An optional playwright-core peer that is not installed.
    '-e',
    'chromium-bidi',
    '--outfile',
    outfile,
  ],
  {
    cwd: packageDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  },
);
const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
if (result.status !== 0 || process.env.MC_STANDALONE_VERBOSE === '1') process.stderr.write(output);
if (result.status !== 0) process.exit(result.status ?? 1);
// Bun prints roughly a thousand lines of compiler warnings from dependencies
// around the build summary; keep only the summary.
const summary = output.split('\n').filter(line => /^\s*\[[\d.]+m?s\]\s|^\s+build id\s/.test(line));
if (summary.length > 0) console.log(summary.join('\n'));
console.log(
  `Built ${outfile} with Bun ${version}. Ship the whole ${outDir} directory: the executable loads the files beside it.`,
);
