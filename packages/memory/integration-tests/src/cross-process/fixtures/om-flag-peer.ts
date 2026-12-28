/**
 * Peer for om-flag-write-order.test.ts. A fresh process, so it has no buffering state in memory and
 * knows only what is stored, as a process running a thread's next step after another process ran
 * the last one. Reads the thread's record from PostgreSQL and asks whether to start a buffer.
 *
 * argv: <connectionString> <schemaName> <threadId> <resourceId> <messageTokens> <bufferTokens> <currentTokens>
 * Sends `ready` once set up, so the test can start it before the step and read without startup
 * delay. On any message, reads the record, sends one PeerResult over IPC, then exits.
 */
import { Memory } from '@mastra/memory';
import { PostgresStore } from '@mastra/pg';

export interface PeerResult {
  isBufferingObservation: boolean;
  lastBufferedAtTokens: number;
  shouldTrigger: boolean;
}

const [connectionString, schemaName, threadId, resourceId, messageTokens, bufferTokens, currentTokens] =
  process.argv.slice(2);

async function main() {
  const store = new PostgresStore({ id: 'om-flag-peer', connectionString: connectionString!, schemaName });
  try {
    const memory = new Memory({
      storage: store,
      options: {
        generateTitle: false,
        observationalMemory: {
          enabled: true,
          scope: 'thread',
          observation: {
            model: 'openai/gpt-4o-mini',
            messageTokens: Number(messageTokens),
            bufferTokens: Number(bufferTokens),
          },
          reflection: { model: 'openai/gpt-4o-mini', observationTokens: 200_000 },
        },
      },
    });
    const engine = (await memory.omEngine)!;
    await store.init();
    process.send!('ready');
    await new Promise(resolve => process.once('message', resolve));
    const record = await engine.getOrCreateRecord(threadId!, resourceId);
    const key = engine.buffering.getLockKey(threadId!, resourceId);
    const result: PeerResult = {
      isBufferingObservation: record.isBufferingObservation,
      lastBufferedAtTokens: record.lastBufferedAtTokens ?? 0,
      // No storage: only the decision is wanted, not a clear of a flag this process thinks is stale.
      shouldTrigger: engine.buffering.shouldTriggerAsyncObservation(
        Number(currentTokens),
        key,
        record,
        undefined,
        Number(messageTokens),
      ),
    };
    process.send!(result);
  } finally {
    await store.close();
  }
}

void main().catch(err => {
  console.error(err);
  process.exit(1);
});
