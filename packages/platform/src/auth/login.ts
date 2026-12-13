import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { release } from 'node:os';

import { platformApiUrl, saveCredentials } from './credentials';
import type { Credentials } from './credentials';

export class LoginCancelledError extends Error {
  constructor() {
    super('Login cancelled.');
    this.name = 'LoginCancelledError';
  }
}

export class LoginTimedOutError extends Error {
  constructor() {
    super('Login timed out.');
    this.name = 'LoginTimedOutError';
  }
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

/** Launch without blocking the loopback server or inheriting opener output. */
export function openBrowser(rawUrl: string): Promise<boolean> {
  const url = toBrowserUrl(rawUrl);
  const launch = (command: string, args: string[], env = process.env) =>
    new Promise<boolean>(resolve => {
      const child = spawn(command, args, { stdio: 'ignore', env });
      child.once('error', () => resolve(false));
      child.once('exit', code => resolve(code === 0));
      child.unref();
    });
  if (process.platform === 'darwin') return launch('open', [url]);
  if (process.platform === 'win32') return launch('rundll32.exe', ['url.dll,FileProtocolHandler', url]);
  if (isWSL())
    return launch(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:MASTRA_OPEN_URL'],
      { ...process.env, MASTRA_OPEN_URL: url },
    );
  // Allow forwarding wrappers, but prevent xdg-open from launching a terminal browser.
  const { DISPLAY, WAYLAND_DISPLAY, BROWSER } = process.env;
  return launch(
    'xdg-open',
    [url],
    DISPLAY || WAYLAND_DISPLAY || BROWSER ? process.env : { ...process.env, BROWSER: 'false' },
  );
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

/** Platform's error redirect after a rejected sign-in, e.g. `email_domain_not_allowed` or `sso_required`. */
interface CallbackError {
  error: string;
}

export function parseCallback(url: URL, state: string): Credentials | CallbackError | null {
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
    const refreshToken = url.searchParams.get('refresh_token');
    return { token, ...(refreshToken ? { refreshToken } : {}), user, organizationId };
  } catch {
    return null;
  }
}

export interface BrowserLoginOptions {
  /** Defaults to {@link platformApiUrl}. */
  apiUrl?: string;
  /** Sent to the Platform for signup attribution, e.g. `mastra-cli`. */
  source?: string;
  /** Rejects `credentials` with {@link LoginTimedOutError} after this long. Defaults to 5 minutes. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Opens the sign-in page in the default browser. Defaults to `true`. */
  openBrowser?: boolean;
  /** Override CLI credential storage when the host manages the session. */
  save?: (creds: Credentials) => Promise<void>;
}

export interface BrowserLogin {
  /** Sign-in page. Show it to the user: the opened browser may not be the one they see (SSH, containers). */
  url: string;
  /** Whether the default browser was opened on `url`. */
  browserOpened: Promise<boolean>;
  /** Resolves with the saved credentials once the user signs in. */
  credentials: Promise<Credentials>;
  /**
   * Finishes sign-in from a callback URL the user copied out of a browser that couldn't reach this machine.
   * Returns `false` when `url` isn't this login's callback.
   */
  complete(url: string): boolean;
  /** Stops waiting and rejects `credentials` with {@link LoginCancelledError}. */
  cancel(): void;
}

/**
 * Starts browser sign-in to Mastra Platform: listens for the Platform's redirect on a localhost port, opens the
 * sign-in page, and saves the credentials to `~/.mastra/credentials.json` once the user signs in.
 */
export async function startBrowserLogin(options: BrowserLoginOptions = {}): Promise<BrowserLogin> {
  const { signal } = options;
  signal?.throwIfAborted();

  const server = createServer();
  const state = randomBytes(16).toString('hex');
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (typeof addr === 'object' && addr) resolve(addr.port);
    });
  });

  if (signal?.aborted) {
    server.close();
    signal.throwIfAborted();
  }
  const params = new URLSearchParams({
    product: 'cli',
    cli_port: String(port),
    state,
    source: options.source ?? 'mastra-cli',
  });
  const url = `${options.apiUrl ?? platformApiUrl()}/v1/auth/login?${params}`;

  const persistence = new AbortController();
  let accepted = false;
  let settled = false;
  let finish!: (result: Credentials | Error) => void;
  const credentials = new Promise<Credentials>((resolve, reject) => {
    const timeout = setTimeout(() => finish(new LoginTimedOutError()), options.timeoutMs ?? 5 * 60 * 1000);
    const handleAbort = () => finish(signal?.reason instanceof Error ? signal.reason : new LoginCancelledError());
    signal?.addEventListener('abort', handleAbort, { once: true });
    finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', handleAbort);
      server.close();
      if (result instanceof Error) {
        persistence.abort(result);
        reject(result);
      } else resolve(result);
    };
  });
  credentials.catch(() => {});

  function accept(result: ReturnType<typeof parseCallback>) {
    if (!result || accepted || settled) return false;
    accepted = true;
    if ('error' in result) finish(new Error(`Sign-in failed: ${result.error}.`));
    else
      Promise.resolve()
        .then(() => {
          persistence.signal.throwIfAborted();
          return options.save ? options.save(result) : saveCredentials(result, persistence.signal);
        })
        .then(
          () => finish(result),
          error => finish(error instanceof Error ? error : new Error('Could not save credentials')),
        );
    return true;
  }
  server.on('request', async (req, res) => {
    const result = parseCallback(new URL(req.url!, `http://localhost:${port}`), state);
    const valid = accept(result);
    const ok =
      valid &&
      (await credentials.then(
        () => true,
        () => false,
      ));
    const error = result && 'error' in result ? result.error : valid ? 'Could not finish sign-in' : undefined;
    res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html', Connection: 'close' });
    res.end(callbackPage({ success: ok, error }));
  });
  return {
    url,
    browserOpened: options.openBrowser === false ? Promise.resolve(false) : openBrowser(url).catch(() => false),
    credentials,
    complete(callbackUrl) {
      return URL.canParse(callbackUrl) && accept(parseCallback(new URL(callbackUrl), state));
    },
    cancel() {
      finish(new LoginCancelledError());
    },
  };
}
