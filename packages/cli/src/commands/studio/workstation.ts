import { getCurrentOrgId, getToken, loadCredentials } from '../auth/credentials.js';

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
  });
}
