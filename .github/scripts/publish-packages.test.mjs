import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./publish-packages.mjs', import.meta.url));

// A small npm registry over real HTTP. `pnpm publish` PUTs `/<name>` with the
// packument; the script GETs `/<name>/<version>` to see what's already there.
// `npm dist-tag add` PUTs `/-/package/<name>/dist-tags/<tag>`; `latest` seeds
// the latest tags and `failDistTag` fails a package's tag moves.
// PUT responses are delayed so concurrent publishes overlap, and every PUT is
// checked against the dependencies that had finished publishing when it arrived.
//
// `GET /<name>` is the install metadata (abbreviated packument) and lists a
// version, with a tarball under `/-/tarball/`, only once npm would serve it:
// `hiddenForReads` leaves it out of a package's first N reads, and
// `neverInstallable` never lists it, like a version npm staged.
// `truncatedTarballs` cut their download short after the headers,
// `mismatchedTarballs` download in full but don't match dist.integrity, and
// `slowTarballs` answer only after a delay.
//
// `tlogConflict` answers a package's next N PUTs with the 409 npm's provenance
// signing gets from the sigstore transparency log. With `uploadedDespiteConflict`
// the version still lands, but GETs only see it `lagMs` later, like npm's CDN.
// A version uploaded here can be read back with its dist.tarball and
// dist.integrity; `corruptTarballs` serves bytes that don't match.
async function startRegistry(
  t,
  {
    published = [],
    failPut = {},
    hangPut = {},
    dependencies = {},
    tlogConflict = {},
    uploadedDespiteConflict = false,
    lagMs = 0,
    latest = {},
    failDistTag = [],
    readToken,
    // Serve under a path, like Google Artifact Registry's /<project>/<repo>/.
    basePath = '',
    corruptTarballs = false,
    hiddenForReads = {},
    neverInstallable = [],
    truncatedTarballs = [],
    mismatchedTarballs = [],
    slowTarballs = {},
    // Where install metadata points dist.tarball, like a CDN on another host.
    tarballOrigin,
  } = {},
) {
  const tarballs = new Map();
  const versions = new Set(published);
  const visibleAt = new Map();
  const hiddenReads = new Map(Object.entries(hiddenForReads));
  const tarballBytes = Buffer.from('tgz');
  const tarballIntegrity = `sha512-${createHash('sha512').update(tarballBytes).digest('base64')}`;
  const conflicts = new Map(Object.entries(tlogConflict));
  const failures = new Map(Object.entries(failPut));
  const hangs = new Map(Object.entries(hangPut));
  const state = {
    puts: [],
    inFlight: 0,
    maxInFlight: 0,
    publishedBeforeDependency: [],
    versions,
    failures,
    distTags: Object.fromEntries(Object.entries(latest).map(([pkg, version]) => [pkg, { latest: version }])),
    distTagPuts: [],
    authorizations: [],
    metadataReads: [],
  };
  const server = createServer((req, res) => {
    if (!req.url.startsWith(`${basePath}/`)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"Not found"}');
      return;
    }
    req.url = req.url.slice(basePath.length);
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      const distTag = req.url.match(/^\/-\/package\/([^/]+)\/dist-tags(?:\/(.+))?$/);
      if (distTag) {
        const pkg = decodeURIComponent(distTag[1]);
        if (req.method === 'PUT') {
          const version = JSON.parse(body);
          if (failDistTag.includes(pkg)) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end('{"error":"Forbidden"}');
            return;
          }
          state.distTagPuts.push(`${pkg}@${version}`);
          state.distTags[pkg] = { ...state.distTags[pkg], [distTag[2]]: version };
        }
        res.writeHead(state.distTags[pkg] ? 200 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify(state.distTags[pkg] ?? {}));
        return;
      }
      const name = decodeURIComponent(req.url.slice(1));
      if (req.method === 'GET' && req.headers.authorization) state.authorizations.push(req.headers.authorization);
      const tarballPath = req.url.match(/^\/-\/tarball\/(.+)\.tgz$/);
      if (req.method === 'GET' && tarballPath) {
        const bytes = tarballs.get(decodeURIComponent(tarballPath[1]));
        res.writeHead(bytes ? 200 : 404, { 'content-type': 'application/octet-stream' });
        res.end(bytes && corruptTarballs ? Buffer.concat([bytes, Buffer.from('x')]) : bytes);
        return;
      }
      const tarball = req.url.match(/^\/-\/tarball\/(.+)\/([^/]+)$/);
      if (req.method === 'GET' && tarball) {
        const pkg = decodeURIComponent(tarball[1]);
        const ok = versions.has(`${pkg}@${decodeURIComponent(tarball[2])}`);
        if (!ok) {
          res.writeHead(404);
          res.end();
          return;
        }
        if (truncatedTarballs.includes(pkg)) {
          res.writeHead(200, { 'content-length': String(tarballBytes.length * 10) });
          res.write(tarballBytes);
          setTimeout(() => res.destroy(), 50);
          return;
        }
        const body = mismatchedTarballs.includes(pkg) ? Buffer.from('tgx') : tarballBytes;
        setTimeout(() => {
          res.writeHead(200, { 'content-length': String(body.length) });
          res.end(body);
        }, slowTarballs[pkg] ?? 0);
        return;
      }
      if (req.method === 'GET' && !name.slice(name.indexOf('/') + 1).includes('/')) {
        state.metadataReads.push(name);
        const hidden = (hiddenReads.get(name) ?? 0) > 0;
        if (hidden) hiddenReads.set(name, hiddenReads.get(name) - 1);
        const listed = [...versions]
          .filter(id => id.startsWith(`${name}@`) && !neverInstallable.includes(name) && !hidden)
          .map(id => id.slice(name.length + 1));
        const base = `${tarballOrigin ?? `http://${req.headers.host}`}/-/tarball/${encodeURIComponent(name)}`;
        res.writeHead(listed.length ? 200 : 404, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name,
            versions: Object.fromEntries(
              listed.map(v => [v, { dist: { tarball: `${base}/${v}`, integrity: tarballIntegrity } }]),
            ),
          }),
        );
        return;
      }
      if (req.method === 'GET') {
        if (readToken && req.headers.authorization !== `Bearer ${readToken}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end('{"error":"Unauthenticated"}');
          return;
        }
        const [, scope, rest] = req.url.match(/^\/(@[^%]+)%2f(.+)$/) ?? [];
        const id = scope ? `${scope}/${decodeURIComponent(rest).replace('/', '@')}` : '';
        const visible = versions.has(id) && Date.now() >= (visibleAt.get(id) ?? 0);
        res.writeHead(visible ? 200 : 404, { 'content-type': 'application/json' });
        const bytes = tarballs.get(id);
        res.end(
          JSON.stringify(
            bytes
              ? {
                  dist: {
                    tarball: `http://${req.headers.host}${basePath}/-/tarball/${encodeURIComponent(id)}.tgz`,
                    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
                  },
                }
              : {},
          ),
        );
        return;
      }
      const packument = JSON.parse(body);
      const version = Object.keys(packument.versions)[0];
      const attachment = Object.values(packument._attachments ?? {})[0];
      state.puts.push({
        name,
        version,
        distTags: packument['dist-tags'],
        tarballSha512: attachment && createHash('sha512').update(Buffer.from(attachment.data, 'base64')).digest('hex'),
      });
      if (hangs.get(name)) {
        // Never answer, like an upload that stalls.
        hangs.set(name, hangs.get(name) - 1);
        return;
      }
      for (const dep of dependencies[name] ?? []) {
        if (![...versions].some(id => id.startsWith(`${dep}@`)))
          state.publishedBeforeDependency.push(`${name} before ${dep}`);
      }
      if (versions.has(`${name}@${version}`)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end('{"error":"You cannot publish over the previously published versions"}');
        return;
      }
      if (conflicts.get(name)) {
        conflicts.set(name, conflicts.get(name) - 1);
        if (uploadedDespiteConflict) {
          versions.add(`${name}@${version}`);
          visibleAt.set(`${name}@${version}`, Date.now() + lagMs);
        }
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error:
              '[TLOG_CREATE_ENTRY_ERROR] error creating tlog entry - (409) an equivalent entry already exists in the transparency log',
          }),
        );
        return;
      }
      state.inFlight++;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      setTimeout(() => {
        state.inFlight--;
        const remaining = failures.get(name);
        if (remaining) {
          if (remaining !== Infinity) failures.set(name, remaining - 1);
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end('{"error":"service unavailable"}');
          return;
        }
        versions.add(`${name}@${version}`);
        if (attachment) tarballs.set(`${name}@${version}`, Buffer.from(attachment.data, 'base64'));
        state.distTags[name] = { ...state.distTags[name], ...packument['dist-tags'] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      }, 200);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    url: `http://127.0.0.1:${server.address().port}${basePath}`,
    state,
    allowDistTag: pkg => failDistTag.splice(failDistTag.indexOf(pkg), 1),
  };
}

function makeWorkspace(t, registryUrl, packages) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'publish-packages-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'fixture', private: true }));
  // The script does its own retries; pnpm's built-in backoff would make the
  // failure tests take minutes.
  writeFileSync(path.join(cwd, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\nfetchRetries: 0\n');
  writeFileSync(path.join(cwd, '.npmrc'), `${registryUrl.replace(/^http:/, '')}/:_authToken=test-token\n`);
  for (const pkg of packages) {
    const dir = path.join(cwd, 'packages', pkg.name.replaceAll('/', '-'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.0.0', ...pkg }));
  }
  // A release publishes from an installed workspace; pnpm 11 can't resolve
  // `workspace:` versions without it. Only workspace links, so no network.
  execFileSync('pnpm', ['install', '--offline', '--ignore-scripts'], { cwd, stdio: 'pipe' });
  return cwd;
}

function run(cwd, registry, extraArgs = [], extraEnv = {}) {
  const env = { ...process.env, PUBLISH_RETRY_DELAY_MS: '10', ...extraEnv };
  delete env.NPM_CONFIG_PROVENANCE;
  delete env.NPM_CONFIG_USERCONFIG;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, '--registry', registry, ...extraArgs], { cwd, env });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => (output += chunk));
    child.stderr.setEncoding('utf8').on('data', chunk => (output += chunk));
    child.on('error', reject);
    child.on('close', status => resolve({ status, output }));
  });
}

// core ← memory (dependency) ← server (peer dependency); voice depends on nothing.
const releasePackages = [
  { name: '@fx/core' },
  { name: '@fx/memory', dependencies: { '@fx/core': 'workspace:*' } },
  { name: '@fx/server', peerDependencies: { '@fx/memory': 'workspace:*' } },
  { name: '@fx/voice' },
  { name: '@fx/internal', private: true },
  { name: '@fx/stable' },
];
const releaseDependencies = { '@fx/memory': ['@fx/core'], '@fx/server': ['@fx/memory'] };

test('a release publishes every new version in parallel, never before the packages it depends on', async t => {
  const registry = await startRegistry(t, { published: ['@fx/stable@1.0.0'], dependencies: releaseDependencies });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url, ['--tag', 'alpha', '--concurrency', '4']);

  assert.equal(status, 0, output);
  assert.deepEqual(registry.state.puts.map(put => put.name).sort(), [
    '@fx/core',
    '@fx/memory',
    '@fx/server',
    '@fx/voice',
  ]);
  assert.deepEqual(registry.state.publishedBeforeDependency, []);
  assert.ok(
    registry.state.maxInFlight >= 2,
    `expected overlapping publishes, max in flight was ${registry.state.maxInFlight}`,
  );
  for (const put of registry.state.puts) assert.deepEqual(put.distTags, { alpha: '1.0.0' });
});

test('a release that fails partway can be re-run and publishes only what is left', async t => {
  const registry = await startRegistry(t, { failPut: { '@fx/memory': Infinity }, dependencies: releaseDependencies });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const first = await run(cwd, registry.url);

  assert.equal(first.status, 1, first.output);
  assert.match(first.output, /Failed to publish @fx\/memory@1\.0\.0 after 3 attempt\(s\)/);
  assert.match(first.output, /Not published because a dependency failed: @fx\/server@1\.0\.0 \(needs @fx\/memory\)/);
  assert.deepEqual([...registry.state.versions].sort(), ['@fx/core@1.0.0', '@fx/stable@1.0.0', '@fx/voice@1.0.0']);

  // npm recovers.
  registry.state.failures.clear();
  registry.state.puts.length = 0;
  const second = await run(cwd, registry.url);

  assert.equal(second.status, 0, second.output);
  assert.deepEqual(
    registry.state.puts.map(put => put.name),
    ['@fx/memory', '@fx/server'],
  );
  assert.deepEqual(registry.state.publishedBeforeDependency, []);
});

test('a temporary npm error during a publish is retried instead of failing the release', async t => {
  const registry = await startRegistry(t, { failPut: { '@fx/voice': 1 }, dependencies: releaseDependencies });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url);

  assert.equal(status, 0, output);
  assert.equal(registry.state.puts.filter(put => put.name === '@fx/voice').length, 2);
  assert.ok(registry.state.versions.has('@fx/voice@1.0.0'));
});

test('a publish that hangs is killed and retried instead of stalling the release', { timeout: 30_000 }, async t => {
  const registry = await startRegistry(t, { hangPut: { '@fx/voice': 1 }, dependencies: releaseDependencies });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url, [], { PUBLISH_TIMEOUT_MS: '3000' });

  assert.equal(status, 0, output);
  assert.match(output, /Timed out after 3s; killed/);
  assert.equal(registry.state.puts.filter(put => put.name === '@fx/voice').length, 2);
  assert.ok(registry.state.versions.has('@fx/voice@1.0.0'));
});

test('a re-run after everything is published does nothing', async t => {
  const published = ['@fx/core', '@fx/memory', '@fx/server', '@fx/voice', '@fx/stable'].map(name => `${name}@1.0.0`);
  const registry = await startRegistry(t, { published });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url);

  assert.equal(status, 0, output);
  assert.equal(registry.state.puts.length, 0);
  assert.match(output, /nothing to publish/);
});

// Google Artifact Registry answers anonymous reads on a private repository
// with 401, even for a version that isn't there.
test('PUBLISH_REGISTRY_TOKEN authenticates the published-version checks on a private registry', async t => {
  const registry = await startRegistry(t, {
    published: ['@fx/stable@1.0.0'],
    dependencies: releaseDependencies,
    readToken: 'read-token',
  });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const anonymous = await run(cwd, registry.url);
  assert.notEqual(anonymous.status, 0, anonymous.output);
  assert.match(anonymous.output, /Could not check .*: 401/);
  assert.equal(registry.state.puts.length, 0);

  const { status, output } = await run(cwd, registry.url, [], { PUBLISH_REGISTRY_TOKEN: 'read-token' });
  assert.equal(status, 0, output);
  assert.deepEqual(registry.state.puts.map(put => put.name).sort(), [
    '@fx/core',
    '@fx/memory',
    '@fx/server',
    '@fx/voice',
  ]);
});

test('--move-latest points latest at every version once all are published, and a re-run finishes a partial move', async t => {
  const registry = await startRegistry(t, {
    published: ['@fx/stable@1.0.0'],
    latest: { '@fx/stable': '1.0.0', '@fx/core': '0.9.0' },
    failDistTag: ['@fx/voice'],
    dependencies: releaseDependencies,
  });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const first = await run(cwd, registry.url, ['--tag', 'pre-latest', '--move-latest']);

  assert.equal(first.status, 1, first.output);
  for (const put of registry.state.puts) assert.deepEqual(put.distTags, { 'pre-latest': '1.0.0' });
  assert.deepEqual(registry.state.distTagPuts.sort(), ['@fx/core@1.0.0', '@fx/memory@1.0.0', '@fx/server@1.0.0']);
  assert.match(first.output, /latest: @fx\/memory \(none\) -> 1\.0\.0/);
  assert.match(first.output, /latest: @fx\/core 0\.9\.0 -> 1\.0\.0/);
  assert.match(first.output, /npm dist-tag add @fx\/voice@1\.0\.0 latest failed/);
  assert.match(first.output, /Moved latest for 3 package\(s\); 1 were already there/);

  const failed = registry.state.distTagPuts.length;
  const rerun = await run(cwd, registry.url, ['--tag', 'pre-latest', '--move-latest']);
  assert.equal(rerun.status, 1, rerun.output);
  assert.equal(registry.state.distTagPuts.length, failed);
  assert.match(rerun.output, /nothing to publish/);
  assert.match(rerun.output, /Moved latest for 0 package\(s\); 4 were already there/);

  registry.allowDistTag('@fx/voice');
  const finish = await run(cwd, registry.url, ['--tag', 'pre-latest', '--move-latest']);
  assert.equal(finish.status, 0, finish.output);
  assert.deepEqual(registry.state.distTagPuts.slice(failed), ['@fx/voice@1.0.0']);
  assert.match(finish.output, /Moved latest for 1 package\(s\); 4 were already there/);
});

test('--move-latest waits until npm serves every version before moving latest', async t => {
  const registry = await startRegistry(t, {
    published: ['@fx/stable@1.0.0'],
    latest: { '@fx/stable': '1.0.0' },
    hiddenForReads: { '@fx/core': 1 },
    dependencies: releaseDependencies,
  });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url, ['--tag', 'pre-latest', '--move-latest'], {
    PUBLISH_INSTALLABLE_POLL_MS: '200',
  });

  assert.equal(status, 0, output);
  assert.match(output, /Waiting for npm to serve 1 version\(s\)/);
  const installable = output.indexOf('All 4 version(s) are installable');
  assert.ok(installable !== -1, output);
  assert.ok(installable < output.indexOf('latest: '), 'latest moved before every version was installable');
  assert.equal(registry.state.distTagPuts.length, 4);
  // @fx/stable was already latest, so its install metadata is never read.
  assert.ok(!registry.state.metadataReads.includes('@fx/stable'));
});

test('--move-latest moves nothing when a version never becomes installable, like a staged one', async t => {
  const registry = await startRegistry(t, { neverInstallable: ['@fx/voice'], dependencies: releaseDependencies });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url, ['--tag', 'pre-latest', '--move-latest'], {
    PUBLISH_INSTALLABLE_POLL_MS: '200',
    PUBLISH_INSTALLABLE_TIMEOUT_MS: '1000',
  });

  assert.equal(status, 1, output);
  assert.deepEqual(registry.state.distTagPuts, []);
  assert.match(output, /Not installable from .* latest was not moved: @fx\/voice@1\.0\.0\. Re-run/);
});

test('--move-latest does not count a tarball download that stops partway', async t => {
  const registry = await startRegistry(t, { truncatedTarballs: ['@fx/voice'], dependencies: releaseDependencies });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url, ['--tag', 'pre-latest', '--move-latest'], {
    PUBLISH_INSTALLABLE_POLL_MS: '200',
    PUBLISH_INSTALLABLE_TIMEOUT_MS: '1500',
  });

  assert.equal(status, 1, output);
  assert.deepEqual(registry.state.distTagPuts, []);
  assert.match(output, /latest was not moved: @fx\/voice@1\.0\.0\./);
});

test('--move-latest does not count a full download that does not match dist.integrity', async t => {
  const registry = await startRegistry(t, { mismatchedTarballs: ['@fx/voice'], dependencies: releaseDependencies });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url, ['--tag', 'pre-latest', '--move-latest'], {
    PUBLISH_INSTALLABLE_POLL_MS: '200',
    PUBLISH_INSTALLABLE_TIMEOUT_MS: '1500',
  });

  assert.equal(status, 1, output);
  assert.deepEqual(registry.state.distTagPuts, []);
  assert.match(output, /latest was not moved: @fx\/voice@1\.0\.0\./);
});

test('--move-latest does not count a tarball that answers after the wait is over', async t => {
  const registry = await startRegistry(t, { slowTarballs: { '@fx/voice': 4000 }, dependencies: releaseDependencies });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url, ['--tag', 'pre-latest', '--move-latest'], {
    PUBLISH_INSTALLABLE_POLL_MS: '200',
    PUBLISH_INSTALLABLE_TIMEOUT_MS: '1500',
  });

  assert.equal(status, 1, output);
  assert.deepEqual(registry.state.distTagPuts, []);
  assert.match(output, /latest was not moved: @fx\/voice@1\.0\.0\./);
});

test('--move-latest sends PUBLISH_REGISTRY_TOKEN only to the registry, not to a tarball host elsewhere', async t => {
  const versions = ['core', 'memory', 'server', 'voice', 'stable'].map(name => `@fx/${name}@1.0.0`);
  const cdn = await startRegistry(t, { published: versions });
  const registry = await startRegistry(t, { dependencies: releaseDependencies, tarballOrigin: cdn.url });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url, ['--tag', 'pre-latest', '--move-latest'], {
    PUBLISH_REGISTRY_TOKEN: 'secret',
    PUBLISH_INSTALLABLE_POLL_MS: '200',
    PUBLISH_INSTALLABLE_TIMEOUT_MS: '3000',
  });

  assert.equal(status, 0, output);
  assert.equal(registry.state.distTagPuts.length, 5);
  assert.ok(registry.state.authorizations.includes('Bearer secret'));
  assert.deepEqual(cdn.state.authorizations, []);
});

test('--move-latest leaves latest alone until every version is published', async t => {
  const registry = await startRegistry(t, { failPut: { '@fx/voice': Infinity }, dependencies: releaseDependencies });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url, ['--tag', 'pre-latest', '--move-latest']);

  assert.equal(status, 1, output);
  assert.deepEqual(registry.state.distTagPuts, []);
});

test('a transparency-log 409 for a version that did reach npm counts as published once npm shows it', async t => {
  const registry = await startRegistry(t, {
    tlogConflict: { '@fx/voice': 1 },
    uploadedDespiteConflict: true,
    lagMs: 3000,
    dependencies: releaseDependencies,
  });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url, [], { PUBLISH_REGISTRY_LAG_MS: '6000' });

  assert.equal(status, 0, output);
  assert.match(output, /Published @fx\/voice@1\.0\.0 .*reported a failure but is on the registry/);
  assert.equal(registry.state.puts.filter(put => put.name === '@fx/voice').length, 1);
});

test('a transparency-log 409 for a version npm does not have is retried with a longer backoff', async t => {
  const registry = await startRegistry(t, { tlogConflict: { '@fx/voice': 4 }, dependencies: releaseDependencies });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url, [], { PUBLISH_REGISTRY_LAG_MS: '0' });

  assert.equal(status, 0, output);
  assert.equal(registry.state.puts.filter(put => put.name === '@fx/voice').length, 5);
  assert.ok(registry.state.versions.has('@fx/voice@1.0.0'));
  // RETRY_DELAY_MS is 10 here: an ordinary failure waits 10, 20; a signing failure 20, 40, 80, 160.
  assert.match(output, /Retrying @fx\/voice@1\.0\.0 \(attempt 1 of 6 failed, provenance signing; next in 0\.02s\)/);
  assert.match(output, /attempt 4 of 6 failed, provenance signing; next in 0\.16s/);
});

test('ordinary failures after a signing failure keep the signing backoff and attempt budget', async t => {
  const registry = await startRegistry(t, {
    tlogConflict: { '@fx/voice': 1 },
    failPut: { '@fx/voice': 4 },
    dependencies: releaseDependencies,
  });
  const cwd = makeWorkspace(t, registry.url, releasePackages);

  const { status, output } = await run(cwd, registry.url, [], { PUBLISH_REGISTRY_LAG_MS: '0' });

  assert.equal(status, 0, output);
  assert.equal(registry.state.puts.filter(put => put.name === '@fx/voice').length, 6);
  assert.match(output, /attempt 3 of 6 failed; next in 0\.08s/);
  assert.match(output, /attempt 5 of 6 failed; next in 0\.2s/);
  assert.doesNotMatch(output, /NaN/);
});

test('a package that fails does not stop packages that do not depend on it', async t => {
  // core ← memory ← server, and core ← tools ← cli: cli is a level after memory but doesn't need it.
  const packages = [
    { name: '@fx/core' },
    { name: '@fx/memory', dependencies: { '@fx/core': 'workspace:*' } },
    { name: '@fx/server', peerDependencies: { '@fx/memory': 'workspace:*' } },
    { name: '@fx/tools', dependencies: { '@fx/core': 'workspace:*' } },
    { name: '@fx/cli', dependencies: { '@fx/tools': 'workspace:*' } },
  ];
  const registry = await startRegistry(t, {
    failPut: { '@fx/memory': Infinity },
    dependencies: { ...releaseDependencies, '@fx/tools': ['@fx/core'], '@fx/cli': ['@fx/tools'] },
  });
  const cwd = makeWorkspace(t, registry.url, packages);

  const { status, output } = await run(cwd, registry.url);

  assert.equal(status, 1, output);
  assert.deepEqual([...registry.state.versions].sort(), ['@fx/cli@1.0.0', '@fx/core@1.0.0', '@fx/tools@1.0.0']);
  assert.deepEqual(registry.state.publishedBeforeDependency, []);
  assert.match(output, /Failed: @fx\/memory@1\.0\.0/);
  assert.match(output, /Not published because a dependency failed: @fx\/server@1\.0\.0 \(needs @fx\/memory\)/);
  assert.match(output, /Published 3 of 5 package\(s\)/);
});

test('a filtered release publishes only the selected packages and the packages they depend on', async t => {
  const { url, state } = await startRegistry(t, { dependencies: releaseDependencies });
  const cwd = makeWorkspace(t, url, releasePackages);

  const { status, output } = await run(cwd, url, ['--tag', 'snapshot-ui', '--pnpm-filter-prod', '@fx/memory...']);

  assert.equal(status, 0, output);
  assert.deepEqual(state.puts.map(put => put.name).sort(), ['@fx/core', '@fx/memory']);
  assert.deepEqual(state.publishedBeforeDependency, []);
  assert.ok(state.puts.every(put => put.distTags['snapshot-ui'] === '1.0.0'));
});

test('--only-prerelease publishes only the versions carrying that prerelease id', async t => {
  const snapshot = '0.0.0-my-branch-20261204120000';
  const packages = [
    { name: '@fx/core' },
    { name: '@fx/memory', version: snapshot, dependencies: { '@fx/core': 'workspace:*' } },
    { name: '@fx/server', version: snapshot, peerDependencies: { '@fx/memory': 'workspace:*' } },
    { name: '@fx/voice', version: '0.0.0-my-branch2-20261204120000' },
    { name: '@fx/stable', version: '1.1.0-alpha.2' },
    { name: '@fx/built', version: '1.2.0+build-my-branch' },
  ];
  const { url, state } = await startRegistry(t);
  const cwd = makeWorkspace(t, url, packages);

  const { status, output } = await run(cwd, url, ['--tag', 'my-branch', '--only-prerelease', 'my-branch']);

  assert.equal(status, 0, output);
  assert.deepEqual(state.puts.map(put => `${put.name}@${put.version}`).sort(), [
    `@fx/memory@${snapshot}`,
    `@fx/server@${snapshot}`,
  ]);
  assert.match(output, /Skipping 4 package\(s\) that are not my-branch prereleases/);

  state.puts.length = 0;
  const alpha = await run(cwd, url, ['--tag', 'alpha', '--only-prerelease', 'alpha']);
  assert.equal(alpha.status, 0, alpha.output);
  assert.deepEqual(
    state.puts.map(put => `${put.name}@${put.version}`),
    ['@fx/stable@1.1.0-alpha.2'],
  );
});

test('a dry run packs every new version and uploads nothing', async t => {
  const { url, state } = await startRegistry(t, { published: ['@fx/stable@1.0.0'] });
  const cwd = makeWorkspace(t, url, releasePackages);

  const { status, output } = await run(cwd, url, ['--dry-run']);

  assert.equal(status, 0, output);
  assert.deepEqual(state.puts, []);
  for (const name of ['@fx/core', '@fx/memory', '@fx/server', '@fx/voice']) {
    assert.match(output, new RegExp(`${name}@1\\.0\\.0`));
  }
  assert.doesNotMatch(output, /@fx\/stable@1\.0\.0/);
});

test('--pack-dir uploads the same tarball bytes to every registry it publishes to', async t => {
  const google = await startRegistry(t, { dependencies: releaseDependencies, basePath: '/mastra-cloud/mastra-npm' });
  const npm = await startRegistry(t, { dependencies: releaseDependencies });
  const packages = releasePackages.filter(pkg => pkg.name !== '@fx/stable');
  const cwd = makeWorkspace(t, google.url, packages);
  appendFileSync(path.join(cwd, '.npmrc'), `${npm.url.replace(/^http:/, '')}/:_authToken=test-token\n`);
  const packDir = path.join(cwd, 'tarballs');

  const first = await run(cwd, google.url, ['--tag', 'alpha', '--pack-dir', packDir]);
  assert.equal(first.status, 0, first.output);
  // Anything that changes what a fresh pack would contain. The second registry
  // must still get the first run's bytes.
  writeFileSync(path.join(cwd, 'packages', '@fx-core', 'index.js'), 'export const rebuilt = true;\n');
  const second = await run(cwd, npm.url, ['--tag', 'alpha', '--pack-dir', packDir]);
  assert.equal(second.status, 0, second.output);

  const uploads = registry =>
    Object.fromEntries(registry.state.puts.map(put => [`${put.name}@${put.version}`, put.tarballSha512]));
  assert.deepEqual(Object.keys(uploads(google)).sort(), [
    '@fx/core@1.0.0',
    '@fx/memory@1.0.0',
    '@fx/server@1.0.0',
    '@fx/voice@1.0.0',
  ]);
  for (const sha of Object.values(uploads(google))) assert.match(sha, /^[0-9a-f]{128}$/);
  assert.deepEqual(uploads(npm), uploads(google));
  assert.deepEqual(npm.state.publishedBeforeDependency, []);
  for (const put of npm.state.puts) assert.deepEqual(put.distTags, { alpha: '1.0.0' });
});

// A re-run of the release job that lost the tarballs Google already got (the
// artifact expired, or the first attempt died before saving it).
test('--reuse-from uploads the bytes another registry already has when the packed tarball is gone', async t => {
  const google = await startRegistry(t, { dependencies: releaseDependencies, basePath: '/mastra-cloud/mastra-npm' });
  const npm = await startRegistry(t, { dependencies: releaseDependencies });
  const packages = releasePackages.filter(pkg => pkg.name !== '@fx/stable');
  const cwd = makeWorkspace(t, google.url, packages);
  appendFileSync(path.join(cwd, '.npmrc'), `${npm.url.replace(/^http:/, '')}/:_authToken=test-token\n`);

  const first = await run(cwd, google.url, ['--tag', 'alpha', '--pack-dir', path.join(cwd, 'first-attempt')]);
  assert.equal(first.status, 0, first.output);
  writeFileSync(path.join(cwd, 'packages', '@fx-core', 'index.js'), 'export const rebuilt = true;\n');
  google.state.authorizations.length = 0;
  const retry = await run(
    cwd,
    npm.url,
    ['--tag', 'alpha', '--pack-dir', path.join(cwd, 'retry'), '--reuse-from', google.url],
    { PUBLISH_REGISTRY_TOKEN: 'npm-only-token' },
  );
  assert.equal(retry.status, 0, retry.output);

  const uploads = registry =>
    Object.fromEntries(registry.state.puts.map(put => [`${put.name}@${put.version}`, put.tarballSha512]));
  assert.equal(Object.keys(uploads(npm)).length, 4);
  assert.deepEqual(uploads(npm), uploads(google));
  assert.match(retry.output, /Reusing the published tarball of @fx\/core@1\.0\.0/);
  // The token for the registry being published to never goes to the other one.
  assert.ok(google.state.puts.length > 0);
  assert.deepEqual(google.state.authorizations, []);
});

test('--reuse-from refuses a downloaded tarball that does not match its integrity', async t => {
  const google = await startRegistry(t, { dependencies: releaseDependencies, corruptTarballs: true });
  const npm = await startRegistry(t, { dependencies: releaseDependencies });
  const packages = releasePackages.filter(pkg => pkg.name === '@fx/core');
  const cwd = makeWorkspace(t, google.url, packages);
  appendFileSync(path.join(cwd, '.npmrc'), `${npm.url.replace(/^http:/, '')}/:_authToken=test-token\n`);
  const first = await run(cwd, google.url, ['--pack-dir', path.join(cwd, 'first-attempt')]);
  assert.equal(first.status, 0, first.output);

  const retry = await run(cwd, npm.url, ['--pack-dir', path.join(cwd, 'retry'), '--reuse-from', google.url]);

  assert.notEqual(retry.status, 0, retry.output);
  assert.match(retry.output, /does not match its integrity/);
  assert.deepEqual(npm.state.puts, []);
});

test('--time-limit also bounds a --reuse-from lookup that never answers', { timeout: 60_000 }, async t => {
  const silent = createServer(() => {});
  await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    silent.closeAllConnections();
    silent.close();
  });
  const npm = await startRegistry(t, { dependencies: releaseDependencies });
  const cwd = makeWorkspace(
    t,
    npm.url,
    releasePackages.filter(pkg => pkg.name === '@fx/voice'),
  );

  const started = Date.now();
  const { status, output } = await run(cwd, npm.url, [
    '--pack-dir',
    path.join(cwd, 'tarballs'),
    '--reuse-from',
    `http://127.0.0.1:${silent.address().port}`,
    '--time-limit',
    '0.05',
  ]);
  const seconds = (Date.now() - started) / 1000;

  // Without the limit, the lookup alone takes three 15-second attempts.
  assert.ok(seconds < 10, `took ${seconds}s with a 3s limit`);
  assert.notEqual(status, 0, output);
  assert.deepEqual(npm.state.puts, []);
});

test('--time-limit kills what the publish started, not just the publish', { timeout: 60_000 }, async t => {
  const registry = await startRegistry(t);
  const cwd = makeWorkspace(t, registry.url, [{ name: '@fx/voice' }]);
  // pnpm stops its own lifecycle scripts when it dies, so a stand-in pnpm
  // whose publish leaves a child behind tells a group kill from a parent kill.
  const bin = path.join(cwd, 'bin');
  const pidFile = path.join(cwd, 'child.pid');
  const realPnpm = execFileSync('which', ['pnpm'], { encoding: 'utf8' }).trim();
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, 'pnpm'),
    `#!/bin/sh\nif [ "$1" = publish ]; then sleep 300 >/dev/null 2>&1 & echo $! > ${pidFile}; wait; fi\nexec ${realPnpm} "$@"\n`,
    { mode: 0o755 },
  );
  // The child doesn't hold the publish's output open, so run() returns even
  // when it survives, and this cleanup stops it.
  let pid;
  t.after(() => {
    try {
      if (pid) process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone, as it should be.
    }
  });

  const { status, output } = await run(cwd, registry.url, ['--time-limit', '0.05'], {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  });

  // Before any assertion, so cleanup has the PID whichever one fails.
  pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0, `no pid in ${pidFile}`);
  assert.notEqual(status, 0, output);
  assert.match(output, /Reached --time-limit; killed/);
  await sleep(200);
  assert.throws(
    () => process.kill(pid, 0),
    { code: 'ESRCH' },
    `process ${pid} that the publish started is still running`,
  );
});

// Google goes first in the alpha job; a stalled upload there must leave npm
// the rest of the job.
test('--time-limit stops a stalled run, and the next registry still publishes', { timeout: 60_000 }, async t => {
  const google = await startRegistry(t, { hangPut: { '@fx/voice': 99 }, dependencies: releaseDependencies });
  const npm = await startRegistry(t, { dependencies: releaseDependencies });
  const cwd = makeWorkspace(t, google.url, releasePackages);
  appendFileSync(path.join(cwd, '.npmrc'), `${npm.url.replace(/^http:/, '')}/:_authToken=test-token\n`);
  const packDir = path.join(cwd, 'tarballs');

  const started = Date.now();
  const limited = await run(cwd, google.url, ['--pack-dir', packDir, '--time-limit', '0.1']);
  const seconds = (Date.now() - started) / 1000;

  assert.notEqual(limited.status, 0, limited.output);
  assert.ok(seconds < 20, `took ${seconds}s with a 6s limit`);
  assert.match(limited.output, /Reached --time-limit; killed/);
  assert.match(limited.output, /Failed: .*@fx\/voice@1\.0\.0/);
  assert.ok(!google.state.versions.has('@fx/voice@1.0.0'));

  const next = await run(cwd, npm.url, ['--pack-dir', packDir, '--reuse-from', google.url]);
  assert.equal(next.status, 0, next.output);
  assert.equal(npm.state.versions.size, 5);
});
