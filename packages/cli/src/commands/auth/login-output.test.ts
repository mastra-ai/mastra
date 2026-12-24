import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isWSL } from './credentials.js';

// Runs the real login in a child process with a stand-in `xdg-open`, because the opener's noise goes straight
// to the terminal and never through the CLI's own output.
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const credentials = new URL('./credentials.ts', import.meta.url).href;

// WSL opens the browser through PowerShell, not xdg-open.
const usesXdgOpen = process.platform === 'linux' && !isWSL();

describe.runIf(usesXdgOpen)('login output', { timeout: 30_000 }, () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mastra-login-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  async function runLogin({ env = {}, exit = 'exit 0' }: { env?: Record<string, string>; exit?: string } = {}) {
    const opener = join(home, 'xdg-open');
    writeFileSync(
      opener,
      `#!/bin/sh\necho "$1" > "${home}/opened"\necho opener-noise\necho opener-noise >&2\n${exit}\n`,
    );
    chmodSync(opener, 0o755);

    const script = `const { login } = await import(${JSON.stringify(credentials)}); await login(undefined, { timeoutMs: 1000 }).catch(() => {});`;
    // The child runs outside Vitest's source aliases, before workspace packages are built in CI.
    const tsconfig = join(home, 'tsconfig.json');
    const auth = fileURLToPath(new URL('../../../../platform/src/auth/index.ts', import.meta.url));
    writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { paths: { '@mastra/platform/auth': [auth] } } }));
    const child = spawn(process.execPath, ['--import', tsx, '--input-type=module', '-e', script], {
      env: { PATH: `${home}${delimiter}${process.env.PATH}`, HOME: home, TSX_TSCONFIG_PATH: tsconfig, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => (output += chunk));
    child.stderr.on('data', chunk => (output += chunk));
    await new Promise(resolve => child.on('close', resolve));

    const opened = join(home, 'opened');
    return { output, openedUrl: existsSync(opened) ? readFileSync(opened, 'utf8').trim() : undefined };
  }

  /** The sign-in links in the output, each alone on its line so a wrapped one can still be clicked or copied. */
  const links = (output: string) => output.match(/^ *https?:\S+$/gm)?.map(link => link.trim());

  it('does not count a terminal browser as opened when there is no display', async () => {
    // The real xdg-open tries $BROWSER, or terminal browsers such as w3m when it is unset.
    const { output } = await runLogin({ exit: '${BROWSER:-true} "$1" || exit 3' });

    expect(links(output)).toHaveLength(1);
    expect(output).not.toContain('Opened a browser');
    expect(output).not.toContain('opener-noise');
  });

  it.each([{}, { DISPLAY: ':0' }, { WAYLAND_DISPLAY: 'wayland-0' }, { BROWSER: 'some-browser' }])(
    'opens the printed link without showing what the opener prints (%o)',
    async env => {
      const { output, openedUrl } = await runLogin({ env });

      expect(links(output)).toEqual([openedUrl]);
      expect(output).toContain('Opened a browser');
      expect(output).not.toContain('opener-noise');
    },
  );

  it('shows only the link when the opener fails', async () => {
    const { output, openedUrl } = await runLogin({ env: { DISPLAY: ':0' }, exit: 'exit 3' });

    expect(openedUrl).toBeDefined();
    expect(links(output)).toEqual([openedUrl]);
    expect(output).not.toContain('Opened a browser');
    expect(output).not.toContain('opener-noise');
  });
});
