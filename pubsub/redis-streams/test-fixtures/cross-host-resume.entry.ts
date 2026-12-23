import { RequestContext } from '@mastra/core/request-context';
import { addContextProbes, createCrossHostRuntime } from './cross-host-resume';

// Host B: no workers. Approves the parked run as a different user, so this host claims the resume
// while host A is the only process consuming workflow events.
const { mastra, agent, storage } = createCrossHostRuntime({
  host: 'B',
  schemaName: process.env.CROSS_HOST_SCHEMA!,
  connectionString: process.env.POSTGRES_CONNECTION_STRING!,
  redisUrl: process.env.REDIS_URL!,
  modelUrl: process.env.CROSS_HOST_MODEL_URL!,
  logFile: process.env.CROSS_HOST_LOG!,
  worker: false,
});
await storage.init();
const requestContext = new RequestContext();
requestContext.set('resume-marker', 'B');
// Answer the way the auth middleware does, or the way a host that approves in code does (Mastra Code's
// controller sets only the legacy `user` key).
if (process.env.CROSS_HOST_LEGACY_USER_ONLY === 'true') requestContext.set('user', { id: 'bob' });
else requestContext.set('mastra__user', { id: 'bob' });
addContextProbes(requestContext, 'B');
const resumed = await agent.approveToolCall({
  runId: process.env.CROSS_HOST_RUN_ID!,
  toolCallId: 'approval-one',
  requestContext,
});
console.log('host-b-approved');
const text = await Promise.race([
  resumed.text,
  new Promise(resolve => setTimeout(() => resolve('reader-timeout'), 30_000)),
]);
console.log(`host-b-text:${text}`);
await mastra.shutdown();
process.exit(0);
