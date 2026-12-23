import { serviceRuntime } from './approval-service.ts';
import type { LinkInput } from '../../src/mastra/approvals/service.ts';

const [root, clock] = process.argv.slice(2);
if (!root || !clock || !process.send) throw new Error('A fixture database, clock and IPC channel are required');

const runtime = serviceRuntime(root, () => Number(clock));
await runtime.repository.initialize();
process.on('message', async (input: LinkInput | 'stop') => {
  if (input === 'stop') {
    await runtime.mastra.shutdown();
    process.disconnect();
    return;
  }
  try {
    const result = await runtime.service.decide(input);
    process.send!({ result });
  } catch (error) {
    process.send!({ error: error instanceof Error ? error.message : 'Unexpected decision error' });
  }
});
process.send({ ready: true });
