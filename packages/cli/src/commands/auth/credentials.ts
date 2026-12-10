import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, release } from 'node:os';
import { join } from 'node:path';

import * as p from '@clack/prompts';

import { isInteractive } from '../../utils/interactive.js';
import { MASTRA_PLATFORM_API_URL } from './client.js';

export { isInteractive };

const CREDENTIALS_DIR = join(homedir(), '.mastra');
const CREDENTIALS_FILE = join(CREDENTIALS_DIR, 'credentials.json');

export interface Credentials {
  token: string;
  refreshToken?: string;
  user: {
    id: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
  };
  organizationId: string;
  currentOrgId?: string;
}

/** Which CLI entry point started the browser login. Sent to the platform for signup attribution. */
export type LoginSource = 'create-mastra' | 'mastra-cli-create' | 'create-factory' | 'mastra-cli';

export interface LoginOptions {
  skipOnInput?: boolean;
  allowLogin?: boolean;
  timeoutMs?: number;
  source?: LoginSource;
}

export class LoginCancelledError extends Error {
  constructor() {
    super('Login cancelled.');
    this.name = 'LoginCancelledError';
  }
}

class LoginTimedOutError extends Error {
  constructor() {
    super('Login timed out.');
    this.name = 'LoginTimedOutError';
  }
}

export async function saveCredentials(creds: Credentials): Promise<void> {
  await mkdir(CREDENTIALS_DIR, { recursive: true, mode: 0o700 });
  await writeFile(CREDENTIALS_FILE, JSON.stringify(creds, null, 2), { mode: 0o600 });
  await chmod(CREDENTIALS_DIR, 0o700).catch(() => {});
  await chmod(CREDENTIALS_FILE, 0o600).catch(() => {});
}

export async function loadCredentials(): Promise<Credentials | null> {
  try {
    const data = await readFile(CREDENTIALS_FILE, 'utf-8');
    return JSON.parse(data) as Credentials;
  } catch {
    return null;
  }
}

export async function clearCredentials(): Promise<void> {
  try {
    await unlink(CREDENTIALS_FILE);
  } catch {
    // file doesn't exist, that's fine
  }
}

export async function getCurrentOrgId(): Promise<string | null> {
  // CI/CD headless path
  const envOrgId = process.env.MASTRA_ORG_ID;
  if (envOrgId) return envOrgId;

  const creds = await loadCredentials();
  if (!creds) return null;
  return creds.currentOrgId ?? creds.organizationId;
}

export async function setCurrentOrgId(orgId: string): Promise<void> {
  const creds = await loadCredentials();
  if (!creds) throw new Error('Not logged in');
  creds.currentOrgId = orgId;
  await saveCredentials(creds);
}

export function isWSL(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    // WSL kernels contain "microsoft" or "WSL" in the version string
    return /microsoft|wsl/i.test(release()) || /microsoft|wsl/i.test(readFileSync('/proc/version', 'utf-8'));
  } catch {
    return false;
  }
}

/**
 * Parses `url` and returns its normalized form. Throws unless it is an http(s) URL, so that values
 * such as `file:`, `javascript:` or option-like strings (`--foo`) never reach the OS opener.
 */
function toBrowserUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Refusing to open invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Refusing to open non-http(s) URL: ${url}`);
  }
  return parsed.href;
}

/** Opens `rawUrl` in the browser. Throws when the user wouldn't see it open or the OS opener fails. */
export function openBrowser(rawUrl: string) {
  const url = toBrowserUrl(rawUrl);
  // Over SSH, macOS and Windows would open it on the remote machine's own screen. Not WSL: people also use SSH
  // to reach WSL on their own PC.
  if (process.env.SSH_CONNECTION && process.platform !== 'linux') {
    throw new Error('The browser would open on the remote machine');
  }
  // Openers such as xdg-open print their own errors. Callers print the link instead.
  const stdio = 'ignore';
  // Use execFileSync (shell: false) with argument arrays so the URL is never parsed by a shell.
  if (process.platform === 'darwin') {
    execFileSync('open', [url], { stdio });
  } else if (process.platform === 'win32') {
    // Not `cmd /c start`: cmd.exe would treat `&`, `|` etc. in the URL as command separators.
    execFileSync('rundll32.exe', ['url.dll,FileProtocolHandler', url], { stdio });
  } else if (isWSL()) {
    // Pass the URL through the environment so it is never parsed as PowerShell code.
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:MASTRA_OPEN_URL'],
      {
        stdio,
        env: { ...process.env, MASTRA_OPEN_URL: url },
      },
    );
  } else {
    // Without a display, xdg-open falls back to terminal browsers (w3m, lynx), which can't finish the sign-in.
    // `false` makes it fail instead. Not skipped: a custom xdg-open may forward the URL to the user's machine.
    const { DISPLAY, WAYLAND_DISPLAY, BROWSER } = process.env;
    const env = DISPLAY || WAYLAND_DISPLAY || BROWSER ? process.env : { ...process.env, BROWSER: 'false' };
    execFileSync('xdg-open', [url], { stdio, env });
  }
}

export async function verifyToken(token: string, signal?: AbortSignal): Promise<boolean> {
  // Use plain fetch — NOT authenticatedFetch — to avoid its 401 interceptor
  // triggering a redundant refresh cycle.
  try {
    const res = await fetch(`${MASTRA_PLATFORM_API_URL}/v1/auth/verify`, {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function tryRefreshToken(creds: Credentials, signal?: AbortSignal): Promise<string | null> {
  if (!creds.refreshToken) return null;

  try {
    // Use plain fetch — NOT createApiClient/authenticatedFetch — to avoid
    // a deadlock: authenticatedFetch intercepts 401s by calling tryRefreshToken,
    // so if this request also 401s we'd infinitely recurse.
    const res = await fetch(`${MASTRA_PLATFORM_API_URL}/v1/auth/refresh-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: creds.refreshToken }),
      signal,
    });
    if (!res.ok) return null;

    const data = (await res.json()) as { accessToken: string; refreshToken: string };
    creds.token = data.accessToken;
    creds.refreshToken = data.refreshToken;
    await saveCredentials(creds);
    return data.accessToken;
  } catch {
    return null;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
}

function callbackPage({ success, error }: { success: boolean; error?: string }): string {
  const title = success ? 'Logged in!' : 'Login failed';
  const message = success
    ? 'You can close this tab and return to the terminal.'
    : error
      ? `${escapeHtml(error)}. Close this tab and return to the terminal.`
      : 'Missing parameters. Close this tab and try again.';

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title} — Mastra</title>
    <style>
      body {
        margin: 0;
        padding: 0;
        background-color: #0d0d0d;
        color: #ffffff;
        font-family: 'Inter', -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
        min-height: 100vh;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .container {
        text-align: center;
      }
      .logo {
        margin-bottom: 1.5rem;
      }
      h1 {
        font-size: 1.75rem;
        font-weight: 600;
        margin: 0 0 0.75rem 0;
      }
      p {
        color: #9ca3af;
        font-size: 1rem;
        margin: 0;
        line-height: 1.6;
      }
    </style>
  </head>
  <body>
    <div class="container">
      <h1>${title}</h1>
      <p>${message}</p>
    </div>
  </body>
</html>`;
}

interface CallbackResult {
  token: string;
  refreshToken: string | null;
  user: Credentials['user'];
  organizationId: string;
}

/** Platform's error redirect after a rejected sign-in, e.g. `email_domain_not_allowed` or `sso_required`. */
interface CallbackError {
  error: string;
}

function parseCallback(url: URL, state: string): CallbackResult | CallbackError | null {
  if (url.pathname !== '/callback') return null;
  const error = url.searchParams.get('error');
  if (error && url.searchParams.get('state') === state) {
    return { error: url.searchParams.get('error_description') || error };
  }
  const token = url.searchParams.get('token');
  const userParam = url.searchParams.get('user');
  const organizationId = url.searchParams.get('org');
  if (url.searchParams.get('state') !== state || !token || !userParam || !organizationId) return null;

  try {
    const user = JSON.parse(decodeURIComponent(userParam)) as Credentials['user'] | null;
    if (typeof user?.email !== 'string') return null;
    return { token, refreshToken: url.searchParams.get('refresh_token'), user, organizationId };
  } catch {
    return null;
  }
}

/**
 * Reads the terminal while waiting for the browser. A pasted URL is passed to `onPaste` on Enter: when the
 * browser runs on another machine, it can't reach the callback server, but its address bar holds the callback.
 * With `onSkip`, any other key skips the login.
 */
function listenForInput({ onSkip, onPaste }: { onSkip?: () => void; onPaste: (text: string) => void }): () => void {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') return () => {};

  const wasRaw = stdin.isRaw;
  // A fresh stdin is neither paused nor flowing; leaving it flowing would keep the process alive after login.
  const wasFlowing = stdin.readableFlowing === true;
  let listening = true;
  let buffer = '';

  const cleanup = () => {
    if (!listening) return;
    listening = false;
    stdin.removeListener('data', handleInput);
    if (!wasRaw) stdin.setRawMode(false);
    if (!wasFlowing) stdin.pause();
  };

  const handleInput = (input: Buffer | string) => {
    const data = typeof input === 'string' ? input : input.toString('utf8');
    if (data.includes('\x03')) {
      cleanup();
      process.kill(process.pid, 'SIGINT');
      return;
    }

    // With a skip key, input that doesn't start with the scheme (even a lone `h`) is a keypress, not a paste.
    buffer += data;
    if (onSkip && !buffer.startsWith('http')) {
      cleanup();
      onSkip();
      return;
    }

    // Raw mode has no line length limit, so long pasted URLs arrive whole (possibly in several chunks).
    const end = buffer.search(/[\r\n]/);
    if (end === -1) return;
    const line = buffer.slice(0, end).trim();
    buffer = '';
    if (line) onPaste(line);
  };

  stdin.setRawMode(true);
  stdin.resume();
  stdin.on('data', handleInput);
  return cleanup;
}

async function loginAttempt(signal?: AbortSignal, options: LoginOptions = {}): Promise<Credentials> {
  signal?.throwIfAborted();

  const server = createServer();
  const state = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).toString('hex');

  const port = await new Promise<number>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (typeof addr === 'object' && addr) {
        resolve(addr.port);
      }
    });
  });

  const loginUrl = `${MASTRA_PLATFORM_API_URL}/v1/auth/login?product=cli&cli_port=${port}&state=${state}&source=${options.source ?? 'mastra-cli'}`;

  // Always print the link, and before opening it: the opened browser may not be the one the user sees (SSH,
  // containers, dev boxes). It stays alone on one line, so it can be clicked or copied when the terminal wraps it.
  console.info(`\n   Sign in to Mastra:\n   ${loginUrl}\n`);
  try {
    openBrowser(loginUrl);
    console.info(`   Opened in your browser.`);
  } catch {
    console.info(`   Open the link in a browser to continue.`);
    if (isWSL()) {
      console.info(`   If sign-in times out, enable localhost forwarding in your .wslconfig.`);
    }
  }
  if (process.stdin.isTTY) {
    console.info(`   If the page fails to load after sign-in, paste its URL here and press Enter.`);
  }
  console.info(`\n   Waiting for sign-in...${options.skipOnInput ? ' Press any key to skip.' : ''}\n`);

  const result = await new Promise<CallbackResult>((resolve, reject) => {
    let settled = false;
    let stopListeningForInput = () => {};
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', handleAbort);
      stopListeningForInput();
      server.close(callback);
      server.closeAllConnections();
    };
    const handleAbort = () => {
      finish(() => reject(signal?.reason instanceof Error ? signal.reason : new Error('Login cancelled')));
    };
    const timeout = setTimeout(
      () => {
        finish(() => reject(new LoginTimedOutError()));
      },
      options.timeoutMs ?? 5 * 60 * 1000,
    );

    signal?.addEventListener('abort', handleAbort, { once: true });
    if (signal?.aborted) {
      handleAbort();
      return;
    }
    const settle = (result: CallbackResult | CallbackError) => {
      if ('error' in result) finish(() => reject(new Error(`Sign-in failed: ${result.error}.`)));
      else finish(() => resolve(result));
    };

    stopListeningForInput = listenForInput({
      onSkip: options.skipOnInput ? () => finish(() => reject(new LoginCancelledError())) : undefined,
      onPaste: text => {
        const result = URL.canParse(text) ? parseCallback(new URL(text), state) : null;
        if (!result) {
          console.info(
            `\n   That doesn't look like the sign-in address. Copy the full URL from the browser's address bar and paste it again.\n`,
          );
          return;
        }
        settle(result);
      },
    });

    server.on('request', (req, res) => {
      const url = new URL(req.url!, `http://localhost:${port}`);
      if (url.pathname !== '/callback') return;

      const result = parseCallback(url, state);
      if (!result || 'error' in result) {
        res.writeHead(400, { 'Content-Type': 'text/html', Connection: 'close' });
        res.end(callbackPage({ success: false, error: result?.error }));
        if (result) settle(result);
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html', Connection: 'close' });
      res.end(callbackPage({ success: true }));

      settle(result);
    });
  });

  const creds: Credentials = {
    token: result.token,
    ...(result.refreshToken ? { refreshToken: result.refreshToken } : {}),
    user: result.user,
    organizationId: result.organizationId,
  };

  await saveCredentials(creds);
  console.info(`   Logged in as ${creds.user.email}\n`);
  return creds;
}

export async function login(signal?: AbortSignal, options: LoginOptions = {}): Promise<Credentials> {
  while (true) {
    try {
      return await loginAttempt(signal, options);
    } catch (error) {
      if (!(error instanceof LoginTimedOutError)) throw error;
    }

    if (!isInteractive()) throw new LoginCancelledError();

    const cancelValue = options.skipOnInput ? 'skip' : 'cancel';
    const choice = await p.select({
      message: 'Browser sign-in timed out.',
      options: [
        { value: 'retry', label: 'Retry' },
        { value: cancelValue, label: options.skipOnInput ? 'Skip platform setup' : 'Cancel login' },
      ],
      initialValue: 'retry',
      showInstructions: false,
      signal,
    });
    if (p.isCancel(choice) || choice === cancelValue) throw new LoginCancelledError();
  }
}

export async function getToken(signal?: AbortSignal, options: LoginOptions = {}): Promise<string> {
  signal?.throwIfAborted();

  // CI/CD headless path
  const envToken = process.env.MASTRA_API_TOKEN;
  if (envToken) return envToken;

  const creds = await loadCredentials();
  signal?.throwIfAborted();
  if (!creds) {
    if (options.allowLogin === false || !isInteractive()) {
      throw new Error('Not logged in. Run `mastra auth login` interactively or set MASTRA_API_TOKEN.');
    }
    const newCreds = await login(signal, options);
    return newCreds.token;
  }

  // Try a quick verify to see if the token is still valid.
  if (await verifyToken(creds.token, signal)) return creds.token;
  signal?.throwIfAborted();

  // Token might be expired — attempt refresh
  const refreshed = await tryRefreshToken(creds, signal);
  if (refreshed) return refreshed;
  signal?.throwIfAborted();

  if (options.allowLogin === false || !isInteractive()) {
    throw new Error('Session expired. Run `mastra auth login` interactively or set MASTRA_API_TOKEN.');
  }
  const newCreds = await login(signal, options);
  return newCreds.token;
}

/**
 * Validate that the user has access to the specified organization.
 * Throws if the org is not in the user's org list.
 */
export async function validateOrgAccess(token: string, orgId: string): Promise<void> {
  const { fetchOrgs } = await import('./api.js');
  const orgs = await fetchOrgs(token);
  const hasAccess = orgs.some(o => o.id === orgId);
  if (!hasAccess) {
    throw new Error(`No access to organization ${orgId}. Run: mastra auth orgs`);
  }
}
