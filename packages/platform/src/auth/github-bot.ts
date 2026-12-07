import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { CreatePlatformGitHubBotInput, PlatformGitHubBot, PlatformGitHubBots } from '../provisioning/index';
import { openBrowser } from './login';

export interface GitHubBotHandoffOptions {
  /** Called with the URL the user must open; defaults to opening it with the OS browser. */
  onUrl?: (url: string) => void;
  /** How long to wait for GitHub before giving up. Default 10 minutes. */
  timeoutMs?: number;
  /** How often to check the Platform for the result. Default 2 seconds. */
  pollMs?: number;
  signal?: AbortSignal;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

async function poll<T>(check: () => Promise<T | undefined>, options: GitHubBotHandoffOptions): Promise<T> {
  const deadline = Date.now() + (options.timeoutMs ?? 10 * 60_000);
  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new Error('Cancelled');
    const found = await check();
    if (found !== undefined) return found;
    await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 2_000));
  }
  throw new Error('Timed out waiting for GitHub');
}

/**
 * Creates a GitHub bot through GitHub's app-manifest flow. GitHub only accepts the manifest as a
 * browser form POST, so this serves a one-shot local page that submits it, opens the browser
 * there, and resolves once the Platform lists the new bot.
 */
export async function createGitHubBotInBrowser(
  bots: PlatformGitHubBots,
  input: CreatePlatformGitHubBotInput,
  options: GitHubBotHandoffOptions = {},
): Promise<PlatformGitHubBot> {
  const before = new Set((await bots.list()).map(b => b.id));
  const { redirectUrl, manifest } = await bots.create(input);
  const page = `<!doctype html><meta charset="utf-8"><title>Create GitHub bot</title>
<form id="f" method="post" action="${escapeHtml(redirectUrl)}">
<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
<noscript><button>Continue to GitHub</button></noscript></form>
<script>document.getElementById('f').submit()</script>`;
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    (options.onUrl ?? openBrowser)(url);
    return await poll(async () => (await bots.list()).find(b => !before.has(b.id) && !b.disabledAt), options);
  } finally {
    server.close();
  }
}

/** Opens the bot's GitHub install page and resolves once the Platform sees it installed. */
export async function installGitHubBotInBrowser(
  bots: PlatformGitHubBots,
  bot: PlatformGitHubBot,
  options: GitHubBotHandoffOptions = {},
): Promise<PlatformGitHubBot> {
  (options.onUrl ?? openBrowser)(bots.installUrl(bot));
  return poll(
    async () => (await bots.list()).find(b => b.id === bot.id && b.installationState === 'installed'),
    options,
  );
}
