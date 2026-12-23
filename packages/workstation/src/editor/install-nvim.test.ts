import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { INSTALL_NVIM, installNvim } from './editor-session.js';
import type { NvimArchive, NvimRelease, SandboxPipe } from './editor-session.js';
import { localExec } from './exec.js';
import type { SandboxExec } from './exec.js';

const SCRIPT_TOOLS = [
  'sh',
  'mkdir',
  'rm',
  'mv',
  'cp',
  'cat',
  'uname',
  'tar',
  'gzip',
  'sed',
  'tr',
  'head',
  'sha256sum',
  'shasum',
];

const NO_HASH = { sha256sum: '#!/bin/sh\nexit 127\n', shasum: '#!/bin/sh\nexit 127\n' };

const url = (version: string, arch: string) =>
  `https://github.com/neovim/neovim/releases/download/${version}/nvim-linux-${arch}.tar.gz`;

/**
 * A sandbox without Neovim: a temp home, a `curl` that serves local archives and logs each URL, and a PATH
 * of only the other tools the install script runs.
 */
function sandbox(tools: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'install-nvim-'));
  const bin = join(home, '.bin');
  mkdirSync(bin);
  // Only the tools the script uses, so a Neovim installed on this machine can't answer for the sandbox's.
  for (const tool of SCRIPT_TOOLS) {
    const path = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (path && !(tool in tools)) symlinkSync(path, join(bin, tool));
  }
  const downloads: Record<string, string> = {};
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/sh
out=
while [ $# -gt 1 ]; do
  case "$1" in -o) out=$2; shift ;; esac
  shift
done
echo "$1" >> "$HOME/curl.log"
file=$(printf '%s' "$DOWNLOADS" | tr ';' '\\n' | sed -n "s|^$1=||p" | head -n 1)
[ -n "$file" ] || exit 22
cp "$file" "$out"
`,
    { mode: 0o755 },
  );
  for (const [name, script] of Object.entries(tools)) writeFileSync(join(bin, name), script, { mode: 0o755 });

  /** Builds an archive holding `bin/nvim` that prints `version`, without serving it. */
  function archive(version: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'nvim-release-'));
    mkdirSync(join(dir, 'nvim-linux', 'bin'), { recursive: true });
    writeFileSync(join(dir, 'nvim-linux', 'bin', 'nvim'), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
    const archive = join(dir, 'nvim.tar.gz');
    execFileSync('tar', ['-czf', archive, '-C', dir, 'nvim-linux']);
    return archive;
  }

  /** Serves an archive holding `bin/nvim` that prints `version`, as `version`'s release; returns its SHA-256. */
  function release(version: string): string {
    const file = archive(version);
    for (const arch of ['x86_64', 'arm64']) downloads[url(version, arch)] = file;
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  }

  /** Runs a command in the sandbox with data on stdin, as the editor's SSH run does. */
  const pipe: SandboxPipe = (command, stdin) =>
    new Promise((resolve, reject) => {
      const child = spawn('sh', ['-c', command], { env: { HOME: home, PATH: bin }, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => (stdout += chunk));
      child.stderr.on('data', chunk => (stderr += chunk));
      child.stdin.end(stdin);
      child.on('error', reject);
      child.on('close', exitCode => resolve({ exitCode, stdout, stderr }));
    });

  const exec: SandboxExec = (command, options = {}) =>
    localExec({
      HOME: home,
      PATH: bin,
      DOWNLOADS: Object.entries(downloads)
        .map(([from, file]) => `${from}=${file}`)
        .join(';'),
    })(command, options);
  const downloaded = () =>
    existsSync(join(home, 'curl.log')) ? readFileSync(join(home, 'curl.log'), 'utf8').trim().split('\n') : [];
  return { home, exec, pipe, archive, release, downloaded };
}

const pin = (version: string, digest: string): NvimRelease => ({ version, sha256: { x86_64: digest, arm64: digest } });

// Each test runs the install script in a real shell; under a loaded machine that has taken past 5s.
describe('installNvim', { timeout: 30_000 }, () => {
  it('installs a release whose archive matches its pin, once', async () => {
    const box = sandbox();
    const digest = box.release('v9.9.9');

    const nvim = await installNvim(box.exec, 'sbx-1', pin('v9.9.9', digest));
    expect(nvim).toBe(join(box.home, '.mastra-workstation/nvim-v9.9.9/bin/nvim'));
    expect(execFileSync(nvim, { encoding: 'utf8' }).trim()).toBe('v9.9.9');
    await installNvim(box.exec, 'sbx-1', pin('v9.9.9', digest));
    expect(box.downloaded()).toHaveLength(1);
  });

  it('installs a newly pinned release in a sandbox that has an older one', async () => {
    const box = sandbox();
    await installNvim(box.exec, 'sbx-1', pin('v9.9.8', box.release('v9.9.8')));

    const nvim = await installNvim(box.exec, 'sbx-1', pin('v9.9.9', box.release('v9.9.9')));
    expect(execFileSync(nvim, { encoding: 'utf8' }).trim()).toBe('v9.9.9');
    expect(box.downloaded()).toEqual([expect.stringContaining('/v9.9.8/'), expect.stringContaining('/v9.9.9/')]);
  });

  it("installs nothing from an archive that doesn't match its pin", async () => {
    const box = sandbox();
    const actual = box.release('v9.9.9');

    await expect(installNvim(box.exec, 'sbx-1', pin('v9.9.9', 'f'.repeat(64)))).rejects.toThrow(
      `has SHA-256 ${actual}, not the pinned ${'f'.repeat(64)}`,
    );
    expect(existsSync(join(box.home, '.mastra-workstation/nvim-v9.9.9'))).toBe(false);
    expect(existsSync(join(box.home, '.mastra-workstation/nvim-v9.9.9.partial'))).toBe(false);
    expect(existsSync(join(box.home, '.mastra-workstation/nvim-v9.9.9.partial.tar.gz'))).toBe(false);
  });

  it('refuses a pin that is not a release tag and SHA-256 digests, before running anything', async () => {
    const box = sandbox();
    box.release('v9.9.9');

    await expect(installNvim(box.exec, 'sbx-1', pin('v9.9.9', ''))).rejects.toThrow(
      "editor.nvim.sha256.x86_64 isn't a SHA-256 hex digest.",
    );
    await expect(installNvim(box.exec, 'sbx-1', pin('../v9', 'f'.repeat(64)))).rejects.toThrow(
      "isn't a Neovim release tag",
    );
    expect(box.downloaded()).toEqual([]);
  });

  it('never installs when the script gets an empty pin, even with nothing to hash the download', async () => {
    // An empty digest must not count as matching an empty pin.
    const box = sandbox(NO_HASH);
    box.release('v9.9.9');

    const result = await box.exec(INSTALL_NVIM, {
      env: { NVIM_VERSION: 'v9.9.9', NVIM_SHA256_X86_64: '', NVIM_SHA256_ARM64: '' },
    });
    expect(result.exitCode).toBe(4);
    expect(existsSync(join(box.home, '.mastra-workstation/nvim-v9.9.9'))).toBe(false);
  });

  it('never installs when the sandbox has no way to hash the download', async () => {
    const box = sandbox(NO_HASH);
    const digest = box.release('v9.9.9');

    await expect(installNvim(box.exec, 'sbx-1', pin('v9.9.9', digest))).rejects.toThrow('not the pinned');
    expect(existsSync(join(box.home, '.mastra-workstation/nvim-v9.9.9'))).toBe(false);
  });

  it("carries the release in from this machine when the sandbox can't download it", async () => {
    // An agent sandbox: GitHub is out of reach, so the sandbox's curl serves nothing.
    const box = sandbox();
    const file = box.archive('v9.9.9');
    const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
    const fetched: string[] = [];
    const archive: NvimArchive = async (release, arch) => {
      fetched.push(`${release.version}/${arch}`);
      return readFileSync(file);
    };

    const nvim = await installNvim(box.exec, 'sbx-1', pin('v9.9.9', digest), { pipe: box.pipe, archive });
    expect(nvim).toBe(join(box.home, '.mastra-workstation/nvim-v9.9.9/bin/nvim'));
    expect(execFileSync(nvim, { encoding: 'utf8' }).trim()).toBe('v9.9.9');
    expect(box.downloaded()).toEqual([expect.stringContaining('/v9.9.9/')]);
    expect(fetched).toEqual([`v9.9.9/${process.arch === 'arm64' ? 'arm64' : 'x86_64'}`]);

    // Installed once, so a second open neither downloads nor carries anything.
    await installNvim(box.exec, 'sbx-1', pin('v9.9.9', digest), { pipe: box.pipe, archive });
    expect(fetched).toHaveLength(1);
  });

  it("sends nothing to the sandbox when the archive fetched here doesn't match its pin", async () => {
    const box = sandbox();
    const file = box.archive('v9.9.9');
    const actual = createHash('sha256').update(readFileSync(file)).digest('hex');
    const piped: string[] = [];

    await expect(
      installNvim(box.exec, 'sbx-1', pin('v9.9.9', 'f'.repeat(64)), {
        pipe: (command, stdin) => (piped.push(command), box.pipe(command, stdin)),
        archive: async () => readFileSync(file),
      }),
    ).rejects.toThrow(`has SHA-256 ${actual}, not the pinned ${'f'.repeat(64)}`);
    expect(piped).toEqual([]);
    expect(existsSync(join(box.home, '.mastra-workstation/nvim-v9.9.9'))).toBe(false);
  });

  it('reports the failed download when there is no way to carry the release in', async () => {
    const box = sandbox();
    box.archive('v9.9.9');

    await expect(installNvim(box.exec, 'sbx-1', pin('v9.9.9', 'f'.repeat(64)))).rejects.toThrow("Couldn't download");
  });
});
