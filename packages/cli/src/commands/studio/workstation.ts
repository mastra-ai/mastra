import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { getCurrentOrgId, getToken, loadCredentials, openBrowser, setCurrentOrgId } from '../auth/credentials.js';
import { workstationSession } from './workstation-session.js';

const KEYS_DIR = join(homedir(), '.mastra');
const SANDBOXES_FILE = join(KEYS_DIR, 'workstation-coding-sandboxes.json');
const API_KEYS_FILE = join(KEYS_DIR, 'workstation-api-keys.json');
// The editor's SSH key and the sandbox host keys it has seen.
const SSH_DIR = join(KEYS_DIR, 'workstation-ssh');

async function readEntries<T>(file: string): Promise<Record<string, T>> {
  try {
    return JSON.parse(await readFile(file, 'utf-8')) as Record<string, T>;
  } catch {
    return {};
  }
}

async function writeEntry<T>(file: string, projectId: string, value: T | undefined): Promise<void> {
  const entries = await readEntries<T>(file);
  if (value === undefined) delete entries[projectId];
  else entries[projectId] = value;
  await mkdir(KEYS_DIR, { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(entries, null, 2), { mode: 0o600 });
}

/**
 * Each project's sandbox for Neovim, by id, so a later session reconnects to it (and the files left
 * there) instead of creating another.
 */
export const workstationSandboxStore = {
  async load(projectId: string): Promise<string | undefined> {
    return (await readEntries<string>(SANDBOXES_FILE))[projectId];
  },
  save: (projectId: string, sandboxId: string) => writeEntry(SANDBOXES_FILE, projectId, sandboxId),
};

/**
 * The Platform API key entered in the Workstation for each organization, readable only by this user,
 * for the services that take an API key but not the CLI sign-in (Knowledge).
 */
export const workstationApiKeyStore = {
  async load(organizationId: string): Promise<string | undefined> {
    return (await readEntries<string>(API_KEYS_FILE))[organizationId];
  },
  save: (organizationId: string, apiKey: string | undefined) => writeEntry(API_KEYS_FILE, organizationId, apiKey),
};

/**
 * The Neovim config to run in sandbox editors in place of the Workstation's: `--nvim-config` alone means the usual
 * one (`$XDG_CONFIG_HOME/nvim`, or `~/.config/nvim`), and the option wins over `MASTRA_WORKSTATION_NVIM_CONFIG`.
 */
export async function nvimConfigDir(option: string | boolean | undefined): Promise<string | undefined> {
  const value = option ?? process.env.MASTRA_WORKSTATION_NVIM_CONFIG;
  if (value === undefined || value === false || value === '') return undefined;
  const dir =
    value === true
      ? join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'nvim')
      : resolve(value.replace(/^~(?=$|\/)/, homedir()));
  if (!(await stat(dir).catch(() => undefined))?.isDirectory())
    throw new Error(`No Neovim config at ${dir}. Pass --nvim-config with the directory holding your init.lua.`);
  return dir;
}

export async function workstationAction(options: {
  project?: string;
  resourceId?: string;
  apiUrl?: string;
  nvimConfig?: string | boolean;
}) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('mastra workstation requires an interactive terminal.');
  const nvimConfig = await nvimConfigDir(options.nvimConfig);
  const envToken = process.env.MASTRA_PLATFORM_ACCESS_TOKEN || process.env.MASTRA_API_TOKEN;
  const accessToken = envToken || (await getToken());
  const credentials = envToken ? undefined : await loadCredentials();
  // An environment token is the caller's to replace; the saved login can be refreshed and signed in again.
  const session = credentials ? workstationSession({ ...credentials, token: accessToken }) : undefined;
  const resourceId = options.resourceId || process.env.MASTRA_RESOURCE_ID || credentials?.user.id;
  if (!resourceId)
    throw new Error(
      'Pass --resource-id with the signed-in user ID, or run mastra auth login. Thread subscriptions require a user session.',
    );
  // Imported one after the other: loading both at once lets a CommonJS dependency of the platform SDK
  // require() chalk while Workstation's ESM import of it is still loading, which Node rejects.
  const { MastraPlatform } = await import('@mastra/platform');
  const { launchWorkstation, runMastraCode, takeMastraCodeLaunch } = await import('@mastra/workstation');
  // The Workstation runs Mastra Code by starting this command again, with where to work in the environment.
  const mastraCode = takeMastraCodeLaunch();
  const platform = new MastraPlatform({
    accessToken,
    // An environment token isn't tied to the saved login, so its organization isn't either. Mastra Code
    // works in the organization the Workstation has open.
    organizationId:
      mastraCode?.organizationId ??
      (envToken ? process.env.MASTRA_ORG_ID || undefined : ((await getCurrentOrgId()) ?? undefined)),
    apiUrl: options.apiUrl,
    fetch: session?.fetch,
  });
  if (mastraCode) return runMastraCode({ platform, launch: mastraCode });
  await launchWorkstation({
    platform,
    projectId: options.project || process.env.MASTRA_PROJECT_ID,
    resourceId,
    mastraCode: { launch: { command: process.execPath, args: [...process.execArgv, ...process.argv.slice(1)] } },
    editor: { sandboxStore: workstationSandboxStore, sshDir: SSH_DIR, ...(nvimConfig ? { nvimConfig } : {}) },
    // An environment token's organization comes from MASTRA_ORG_ID, not the saved login, so an
    // in-app switch is kept for the session only in that case.
    onOrganizationChange: envToken ? undefined : organizationId => setCurrentOrgId(organizationId),
    auth: session?.auth,
    apiKeyStore: workstationApiKeyStore,
    openUrl: openBrowser,
  });
}
