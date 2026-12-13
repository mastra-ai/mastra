import { constants } from 'node:fs';
import { chmod, mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import * as p from '@clack/prompts';
import {
  isWSL,
  LoginCancelledError,
  LoginTimedOutError,
  refreshToken,
  startBrowserLogin,
  verifyToken as verifyPlatformToken,
} from '@mastra/platform/auth';
import type { Credentials } from '@mastra/platform/auth';

import { MASTRA_PLATFORM_API_URL } from './client.js';

export { isWSL, LoginCancelledError, openBrowser } from '@mastra/platform/auth';
export type { Credentials } from '@mastra/platform/auth';

const CREDENTIALS_DIR = join(homedir(), '.mastra');
const CREDENTIALS_FILE = join(CREDENTIALS_DIR, 'credentials.json');

/** Which CLI entry point started the browser login. Sent to the platform for signup attribution. */
export type LoginSource = 'create-mastra' | 'mastra-cli-create' | 'create-factory' | 'mastra-cli';

export interface LoginOptions {
  skipOnInput?: boolean;
  allowLogin?: boolean;
  timeoutMs?: number;
  source?: LoginSource;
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

export function verifyToken(token: string, signal?: AbortSignal): Promise<boolean> {
  return verifyPlatformToken(token, { apiUrl: MASTRA_PLATFORM_API_URL, signal });
}

export async function tryRefreshToken(creds: Credentials, signal?: AbortSignal): Promise<string | null> {
  if (!creds.refreshToken) return null;
  const pair = await refreshToken(creds.refreshToken, { apiUrl: MASTRA_PLATFORM_API_URL, signal });
  if (!pair) return null;
  const current = await loadCredentials();
  if (!current || current.token !== creds.token || current.refreshToken !== creds.refreshToken) return null;
  const next = { ...current, ...pair };
  try {
    // Never recreate a session unlinked by logout between the check and the write.
    await writeFile(CREDENTIALS_FILE, JSON.stringify(next, null, 2), { flag: constants.O_WRONLY | constants.O_TRUNC });
  } catch {
    return null;
  }
  Object.assign(creds, next);
  return pair.token;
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
  console.info('\n   Logging in to Mastra...\n');

  const browserLogin = await startBrowserLogin({
    apiUrl: MASTRA_PLATFORM_API_URL,
    source: options.source ?? 'mastra-cli',
    timeoutMs: options.timeoutMs,
    signal,
  });

  // Always print the link: the opened browser may not be the one the user sees (SSH, containers, dev boxes).
  console.info(`   Opening browser. If it doesn't open, visit:\n   ${browserLogin.url}\n`);
  let waiting = true;
  void browserLogin.browserOpened.then(opened => {
    if (!waiting) return;
    if (opened) {
      console.info(`   Opened a browser. If you don't see it, use the link above.`);
      return;
    }
    console.info(`   Could not open browser automatically. Open the URL above.\n`);
    if (isWSL()) {
      console.info(`   Note: If login times out, ensure localhost forwarding is enabled in your .wslconfig.\n`);
    }
  });
  if (process.stdin.isTTY) {
    console.info(
      `   Signing in on another device? If the page fails to load after sign-in, paste its URL here and press Enter.\n`,
    );
  }
  console.info(
    options.skipOnInput
      ? `   Waiting for browser sign-in. Press any key to skip this step.\n`
      : `   Waiting for browser sign-in...\n`,
  );

  const stopListeningForInput = listenForInput({
    onSkip: options.skipOnInput ? () => browserLogin.cancel() : undefined,
    onPaste: text => {
      if (!browserLogin.complete(text)) {
        console.info(
          `\n   That doesn't look like the sign-in address. Copy the full URL from the browser's address bar and paste it again.\n`,
        );
      }
    },
  });

  try {
    const creds = await browserLogin.credentials.finally(() => {
      waiting = false;
    });
    await saveCredentials(creds);
    console.info(`   Logged in as ${creds.user.email}\n`);
    return creds;
  } finally {
    stopListeningForInput();
  }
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

export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env.CI;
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
