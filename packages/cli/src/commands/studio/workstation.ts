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
  const [{ MastraPlatform }, { launchPlatformTui }] = await Promise.all([
    import('@mastra/platform'),
    import('@mastra/platform-tui'),
  ]);
  await launchPlatformTui({
    platform: new MastraPlatform({
      accessToken,
      organizationId: (await getCurrentOrgId()) ?? undefined,
      apiUrl: options.apiUrl,
    }),
    projectId: options.project || process.env.MASTRA_PROJECT_ID,
    resourceId,
  });
}
