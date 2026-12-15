import { resourceId, startTestPlatform } from './test-server.js';
import { launchWorkstation } from './index.js';

const server = await startTestPlatform();
// The demo proves the Workstation creates a Gateway key for itself: no key is configured, and a
// real key in the caller's environment must not leak into the fixture Gateway.
delete process.env.MASTRA_GATEWAY_API_KEY;
try {
  await launchWorkstation({
    platform: server.platform,
    resourceId,
    assistant: { gatewayUrl: server.assistantGateway.gatewayUrl },
  });
} finally {
  await server.close();
}
