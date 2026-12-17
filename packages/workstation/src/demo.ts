import { MastraPlatform } from '@mastra/platform';
import { resourceId, startTestPlatform } from './test-server.js';
import { launchWorkstation, runMastraCode, takeMastraCodeLaunch } from './index.js';

// Mastra Code runs this file again, as `mastra workstation` runs itself again, against the same fixture.
const mastraCode = takeMastraCodeLaunch();
if (mastraCode) {
  await runMastraCode({
    platform: new MastraPlatform({
      accessToken: 'local-demo',
      apiUrl: process.env.WORKSTATION_DEMO_API_URL,
      organizationId: mastraCode.organizationId,
      observabilityEndpoints: JSON.parse(process.env.WORKSTATION_DEMO_OBSERVABILITY ?? '{}') as Record<string, string>,
    }),
    launch: mastraCode,
  });
} else {
  const server = await startTestPlatform();
  // The demo proves the Workstation creates a Gateway key for itself: no key is configured, and a
  // real key in the caller's environment must not leak into the fixture Gateway.
  delete process.env.MASTRA_GATEWAY_API_KEY;
  process.env.WORKSTATION_DEMO_API_URL = server.apiUrl;
  process.env.WORKSTATION_DEMO_OBSERVABILITY = JSON.stringify(server.observabilityEndpoints);
  try {
    await launchWorkstation({
      platform: server.platform,
      resourceId,
      mastraCode: {
        gatewayUrl: server.gateway.gatewayUrl,
        launch: { command: process.execPath, args: [...process.execArgv, ...process.argv.slice(1)] },
      },
    });
  } finally {
    await server.close();
  }
}
