import { resourceId, startTestPlatform } from './test-server.js';
import { launchPlatformTui } from './index.js';

const server = await startTestPlatform();
try {
  await launchPlatformTui({ platform: server.platform, resourceId });
} finally {
  await server.close();
}
