import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getCurrentOrgId, getToken, loadCredentials, setCurrentOrgId } from '../auth/credentials.js';

const KEYS_DIR = join(homedir(), '.mastra');
const KEYS_FILE = join(KEYS_DIR, 'workstation-gateway-keys.json');

async function readKeys(): Promise<Record<string, { keyId: string; apiKey: string }>> {
  try {
    return JSON.parse(await readFile(KEYS_FILE, 'utf-8')) as Record<string, { keyId: string; apiKey: string }>;
  } catch {
    return {};
  }
}

/**
 * Where the Workstation keeps the Gateway keys it creates for itself, one per project, beside the
 * saved login. A key is only shown once at creation, so losing this file means creating a new one.
 */
export const workstationGatewayKeyStore = {
  async load(projectId: string): Promise<string | undefined> {
    return (await readKeys())[projectId]?.apiKey;
  },
  async save(projectId: string, key: { keyId: string; apiKey: string }): Promise<void> {
    const keys = await readKeys();
    keys[projectId] = key;
    await mkdir(KEYS_DIR, { recursive: true, mode: 0o700 });
    await writeFile(KEYS_FILE, JSON.stringify(keys, null, 2), { mode: 0o600 });
  },
};

export async function workstationAction(options: { project?: string; resourceId?: string; apiUrl?: string }) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('mastra workstation requires an interactive terminal.');
  const envToken = process.env.MASTRA_PLATFORM_ACCESS_TOKEN || process.env.MASTRA_API_TOKEN;
  const accessToken = envToken || (await getToken());
  const credentials = envToken ? undefined : await loadCredentials();
  const resourceId = options.resourceId || process.env.MASTRA_RESOURCE_ID || credentials?.user.id;
  if (!resourceId)
    throw new Error(
      'Pass --resource-id with the signed-in user ID, or run mastra auth login. Thread subscriptions require a user session.',
    );
  // Imported one after the other: loading both at once lets a CommonJS dependency of the platform SDK
  // require() chalk while Workstation's ESM import of it is still loading, which Node rejects.
  const { MastraPlatform } = await import('@mastra/platform');
  const { launchWorkstation } = await import('@mastra/workstation');
  await launchWorkstation({
    platform: new MastraPlatform({
      accessToken,
      // An environment token isn't tied to the saved login, so its organization isn't either.
      organizationId: envToken ? process.env.MASTRA_ORG_ID || undefined : ((await getCurrentOrgId()) ?? undefined),
      apiUrl: options.apiUrl,
    }),
    projectId: options.project || process.env.MASTRA_PROJECT_ID,
    resourceId,
    assistant: { keyStore: workstationGatewayKeyStore },
    // An environment token's organization comes from MASTRA_ORG_ID, not the saved login, so an
    // in-app switch is kept for the session only in that case.
    onOrganizationChange: envToken ? undefined : organizationId => setCurrentOrgId(organizationId),
  });
}
