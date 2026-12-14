import { MastraPlatform } from '@mastra/platform';
import { launchWorkstation } from './index.js';

const resourceId = process.env.MASTRA_RESOURCE_ID;
if (!resourceId) throw new Error('Set MASTRA_RESOURCE_ID to the signed-in user ID.');
await launchWorkstation({ platform: new MastraPlatform(), resourceId, projectId: process.env.MASTRA_PROJECT_ID });
