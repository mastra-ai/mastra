import { fileURLToPath } from 'node:url';

import { InternalMastraMCPClient } from '../client/client.js';
import type { MastraMCPServerDefinition } from '../client/types.js';

// Two real stdio clients in one host. Their process hooks live in a module-level owner shared by
// the whole process, so the host prints the listener counts after every step that can change
// them: connecting the second client must not double the listeners, disconnecting one must keep
// them for the other, and disconnecting the last must return to baseline (#29547).
//
// `both` hooks both clients, `mixed` hooks only the first: the unhooked client must neither add
// nor release another client's listeners, and the last hooked disconnect must still release them.
type Mode = 'both' | 'mixed';

const mode: Mode = process.argv[2] === 'mixed' ? 'mixed' : 'both';

const server = {
  command: process.execPath,
  args: ['--import', 'tsx', fileURLToPath(new URL('./noisy-server.ts', import.meta.url))],
  stderr: 'pipe',
} satisfies MastraMCPServerDefinition;

const countedEvents = ['beforeExit', 'SIGINT', 'SIGTERM', 'SIGHUP', 'exit', 'message'] as const;
const listenerCounts = () => Object.fromEntries(countedEvents.map(event => [event, process.listenerCount(event)]));
const report = (stage: string) => console.log(`host: counts ${stage} ${JSON.stringify(listenerCounts())}`);

const first = new InternalMastraMCPClient({ name: 'lifecycle-first', server });
const second = new InternalMastraMCPClient({
  name: 'lifecycle-second',
  server,
  ...(mode === 'mixed' ? { registerProcessHooks: false } : {}),
});

const connectBoth = async () => {
  await first.connect();
  await second.connect();
};

const steps: Array<{ stage: string; run: () => Promise<void> }> =
  mode === 'mixed'
    ? [
        { stage: 'both-connected', run: connectBoth },
        { stage: 'after-first-disconnect', run: () => first.disconnect() },
        { stage: 'after-second-disconnect', run: () => second.disconnect() },
      ]
    : [
        { stage: 'both-connected', run: connectBoth },
        { stage: 'after-first-disconnect', run: () => first.disconnect() },
        { stage: 'after-repeat-first-disconnect', run: () => first.disconnect() },
        { stage: 'after-last-disconnect', run: () => second.disconnect() },
        {
          stage: 'after-reconnect',
          run: async () => {
            await first.connect();
          },
        },
        { stage: 'after-final-disconnect', run: () => first.disconnect() },
      ];

report('before');
for (const step of steps) {
  await step.run();
  report(step.stage);
}

console.log('host: READY');
process.exit(0);
