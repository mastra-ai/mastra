// Checks the package as users install it: packs it with pnpm (which turns `workspace:` and
// `catalog:` ranges into real versions), installs the tarball with npm into a temporary
// directory, and imports every export from plain Node. Every workspace package the plugin depends
// on, directly or transitively, is packed and installed from this worktree too, so the plugin runs
// against the code beside it.
// Run through `pnpm test:package` after the gate build
// (`pnpm turbo build --filter=@mastra/opencode...`), which builds those dependencies.
// Pattern: opencode-super-sessions scripts/check-package.mjs.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const directory = mkdtempSync(path.join(tmpdir(), 'mastra-om-package-'));

/**
 * The JavaScript entry of each `exports` key that resolves to a built file, in plain Node terms.
 * Entries whose file is not built (the desktop bundle before its build exists) are skipped.
 */
function builtExports() {
  const entries = {};
  for (const [name, target] of Object.entries(manifest.exports)) {
    if (name === './package.json') continue;
    const file = typeof target === 'string' ? target : (target.import ?? target.require ?? target.default);
    if (typeof file === 'string' && existsSync(path.join(root, file))) entries[name] = file;
  }
  return entries;
}

/**
 * The JavaScript entry of `npm` or `pnpm`, run with this Node. On Windows the commands are `.cmd`
 * shims that only start through a shell, which would split and re-join the arguments unescaped.
 */
function cli(name) {
  // `pnpm test:package` exposes pnpm's own entry.
  if (name === 'pnpm' && /pnpm/.test(process.env.npm_execpath ?? '')) return process.env.npm_execpath;
  const relative = name === 'npm' ? 'node_modules/npm/bin/npm-cli.js' : 'node_modules/pnpm/bin/pnpm.cjs';
  return (process.env.PATH ?? '')
    .split(path.delimiter)
    .map(entry => path.join(entry, relative))
    .find(entry => existsSync(entry));
}

/** Runs `npm` or `pnpm` and returns its stdout. */
function run(command, args, cwd) {
  const entry = cli(command);
  const options = { cwd, encoding: 'utf8', timeout: 900_000, maxBuffer: 50 * 1024 * 1024 };
  if (entry) return execFileSync(process.execPath, [entry, ...args], options);
  assert.ok(process.platform !== 'win32', `Cannot locate the ${command} CLI on PATH`);
  return execFileSync(command, args, options);
}

/** Module specifiers a built file imports statically or dynamically. */
function importsOf(file) {
  const code = readFileSync(file, 'utf8');
  const found = new Set();
  for (const match of code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g)) found.add(match[1]);
  return [...found];
}

/** Every file of `dist` an entry reaches through relative imports, the entry included. */
function graphOf(entry) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of importsOf(file)) {
      if (specifier.startsWith('.')) stack.push(path.resolve(path.dirname(file), specifier));
    }
  }
  return [...seen];
}

try {
  const entries = builtExports();
  // Every export is required: a package without its desktop bundle is a broken package.
  for (const name of ['.', './tui', './rpc', './gui-experimental']) {
    assert.ok(entries[name], `Export ${name} is not built; run pnpm turbo build --filter=@mastra/opencode...`);
  }

  // The TUI and the RPC contract load in the TUI process, which has no server modules and, under
  // Bun, no Node built-ins for plugins. The build strips the `node:` prefix, so bare built-in
  // names are checked too.
  for (const name of ['./tui', './rpc']) {
    for (const file of graphOf(path.join(root, entries[name]))) {
      for (const specifier of importsOf(file)) {
        const where = `${path.relative(root, file)} (reached from ${name})`;
        assert.ok(!specifier.startsWith('node:') && !isBuiltin(specifier), `${where} imports ${specifier}`);
        assert.ok(!specifier.startsWith('@mastra/'), `${where} imports server code from ${specifier}`);
        assert.ok(!/\/server\//.test(specifier), `${where} imports server code from ${specifier}`);
      }
    }
  }

  const packed = JSON.parse(run('pnpm', ['pack', '--json', '--pack-destination', directory], root));
  const files = packed.files.map(file => file.path);
  for (const file of Object.values(entries)) {
    assert.ok(files.includes(file.replace(/^\.\//, '')), `The tarball lacks ${file}`);
  }
  for (const file of files) {
    assert.ok(
      /^(dist\/.+\.(?:js|cjs|mjs|d\.ts|css)|package\.json|README\.md|CHANGELOG\.md|LICENSE(?:\.md)?)$/.test(file),
      `The tarball ships ${file}`,
    );
    assert.ok(!/(?:\.map$|^test\/|^src\/)/.test(file), `The tarball ships ${file}`);
    // Test support compiled next to the code: `test-*` or `test.*` segments, fixture directories,
    // `*.test.*` and `*.fixture.*` files. A module merely named `fixtures.js` is fine.
    assert.ok(
      !/(?:^|\/)(?:test[-.]|__fixtures__\/|fixtures?\/)|\.test\.|\.fixture\./.test(file),
      `The tarball ships test support: ${file}`,
    );
  }

  // Every workspace package the plugin reaches through `dependencies`, directly or through
  // another workspace package (such as @mastra/schema-compat under @mastra/core), packed from this
  // worktree. pnpm links each workspace dependency into its dependent's node_modules. pnpm runs
  // their `prepack` scripts, which write generated docs into their own ignored build output.
  const local = {};
  const pending = [{ dependent: root, dependencies: manifest.dependencies }];
  while (pending.length > 0) {
    const { dependent, dependencies } = pending.pop();
    for (const [name, range] of Object.entries(dependencies ?? {})) {
      if (!String(range).startsWith('workspace:') || local[name]) continue;
      const source = realpathSync(path.join(dependent, 'node_modules', name));
      const tarball = JSON.parse(run('pnpm', ['pack', '--json', '--pack-destination', directory], source));
      local[name] = `file:./${path.basename(tarball.filename)}`;
      const sourceManifest = JSON.parse(readFileSync(path.join(source, 'package.json'), 'utf8'));
      pending.push({ dependent: source, dependencies: sourceManifest.dependencies });
    }
  }
  assert.ok(Object.keys(local).length > 0, 'No workspace dependencies were packed');

  writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: {
        '@mastra/opencode': `file:./${path.basename(packed.filename)}`,
        ...local,
        // `@opencode/plugin/tui` imports Solid, which the OpenCode TUI provides to plugins at
        // runtime and this package declares as an optional peer. Installing it stands in for the host.
        'solid-js': manifest.devDependencies['solid-js'],
      },
      // Every package that depends on a workspace package gets the local tarball, never a
      // published release with the same version number.
      overrides: Object.fromEntries(Object.keys(local).map(name => [name, `$${name}`])),
    }),
  );
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false'], directory);
  // npm records where each installed copy came from; every copy of a workspace package, nested
  // ones included, must be the local tarball.
  const lock = JSON.parse(readFileSync(path.join(directory, 'node_modules', '.package-lock.json'), 'utf8'));
  for (const [where, entry] of Object.entries(lock.packages)) {
    const name = Object.keys(local).find(candidate => where.endsWith(`node_modules/${candidate}`));
    if (name === undefined) continue;
    assert.ok(String(entry.resolved).startsWith('file:'), `${where} came from ${entry.resolved}, not this worktree`);
  }

  const lines = [
    "import assert from 'node:assert/strict';",
    "import { fileURLToPath } from 'node:url';",
    "import { Host } from '@opencode/plugin/host';",
    "const server = (await import('@mastra/opencode')).default;",
    "assert.equal(server.id, 'mastra-om');",
    "assert.equal(typeof server.setup, 'function');",
    "const tui = (await import('@mastra/opencode/tui')).default;",
    "assert.equal(tui.id, 'mastra-om.tui');",
    "assert.equal(typeof tui.setup, 'function');",
    "const { MastraOm } = await import('@mastra/opencode/rpc');",
    "assert.equal(MastraOm.id, 'mastra-om');",
    // The host resolves the installed package's parts through the same exports.
    "const resolved = Host.resolve({ directory: fileURLToPath(new URL('./node_modules/@mastra/opencode/', import.meta.url)) });",
    'assert.ok(resolved.server && resolved.tui && resolved.rpc && resolved.gui);',
  ];
  // The desktop bundle as the app's main process evaluates it (evaluatePluginBundle in
  // @opencode/plugin/gui/host): shared modules are real, window-only modules are inert
  // placeholders, and nothing else is provided, so the bundle may require only those. Pattern:
  // opencode-super-sessions scripts/check-package.mjs.
  lines.push(String.raw`
import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
const code = readFileSync(new URL(resolved.gui), 'utf8');
const required = [...new Set([...code.matchAll(/\brequire\((["'])([^"']+)\1\)/g)].map(match => match[2]))];
const { pluginSharedModules, pluginWindowModules } = await import(
  new URL('./modules.js', import.meta.resolve('@opencode/plugin/gui/main')).href
);
const provided = new Set([...pluginSharedModules, ...pluginWindowModules]);
assert.deepEqual(required.filter(name => !provided.has(name) || isBuiltin(name) || name === 'electron'), [],
  'The desktop bundle requires a module the app does not provide');
const modules = new Map();
for (const name of required) {
  if (!pluginSharedModules.includes(name)) continue;
  modules.set(name, await import(name === '@opencode/plugin/gui' ? '@opencode/plugin/gui/main' : name));
}
const inert = new Proxy(function inert() {}, {
  get: (_, key) => (key === 'then' ? undefined : inert),
  apply: () => inert,
  construct: () => inert,
});
const module = { exports: {} };
new Function('require', 'module', 'exports', code)(name => modules.get(name) ?? inert, module, module.exports);
const gui = 'default' in module.exports ? module.exports.default : module.exports;
assert.equal(typeof gui.setup, 'function');
`);
  writeFileSync(path.join(directory, 'smoke.mjs'), `${lines.join('\n')}\n`);
  execFileSync(process.execPath, ['smoke.mjs'], { cwd: directory, stdio: 'inherit', timeout: 60_000 });

  console.log(
    `Verified ${path.basename(packed.filename)}: ${Object.keys(entries).join(', ')}; ` +
      `from this worktree: ${Object.keys(local).sort().join(', ')}`,
  );
} finally {
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
