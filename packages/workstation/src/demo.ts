import { resourceId, startTestPlatform } from './test-server.js';
import { launchWorkstation } from './index.js';

const server = await startTestPlatform();
try {
  await launchWorkstation({ platform: server.platform, resourceId, assistant: server.assistantGateway });
} finally {
  await server.close();
}
