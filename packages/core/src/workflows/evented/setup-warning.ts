import type { MastraServerCache } from '../../cache/base';
import { InMemoryServerCache } from '../../cache/inmemory';
import { CachingPubSub } from '../../events/caching-pubsub';
import type { PubSub } from '../../events/pubsub';
import { reachesOtherProcesses } from '../../events/reach';
import type { Mastra } from '../../mastra';
import type { WorkflowsStorage } from '../../storage/domains/workflows/base';

const DOCS_URL = 'https://mastra.ai/docs/server/pubsub#evented-workflows-and-agents';

const warnedHosts = new WeakSet<Mastra>();
const warnedSignalHosts = new WeakSet<Mastra>();
const warnedCacheHosts = new WeakSet<Mastra>();

/**
 * Whether each process keeps its own copy of the run logs `cache` holds while
 * `pubsub` carries the runs to other processes. Only `InMemoryServerCache` is
 * known to be process-local; any other cache is assumed to be shared.
 */
export function keepsRunLogsInProcess(pubsub: PubSub, cache: MastraServerCache | undefined): boolean {
  return cache instanceof InMemoryServerCache && reachesOtherProcesses(pubsub);
}

/**
 * Evented runs spread over several processes need a pubsub that hands a stopped
 * worker's event to another worker, and a store whose step guards let one
 * delivery of a step commit. Logs once per Mastra instance when the pubsub
 * reaches other processes and one of the two is missing.
 *
 * It judges the setup, not how many processes use it: Mastra can't count them.
 * A pubsub that stays inside the process is left alone, since no other process
 * can take part in its runs. `MASTRA_DISABLE_EVENTED_SETUP_WARNING=true`
 * disables it for a shared transport used by one process.
 *
 * The message names no supported pubsub or store. The docs page it links to is
 * the one place that lists them.
 */
export function warnUnsupportedEventedSetup(mastra: Mastra, workflowsStore?: WorkflowsStorage): void {
  if (warnedHosts.has(mastra) || process.env.MASTRA_DISABLE_EVENTED_SETUP_WARNING === 'true') return;
  if (!reachesOtherProcesses(mastra.pubsub)) return;

  const pubsub = mastra.pubsub.__rawBus();
  let missing: string | undefined;
  if (!pubsub.redeliversUnacked) {
    missing = `${pubsub.constructor.name} doesn't redeliver unacknowledged events`;
  } else if (workflowsStore && !workflowsStore.supportsWorkflowStepGuards()) {
    missing = `the workflows store has no step guards`;
  }
  if (!missing) return;

  warnedHosts.add(mastra);
  // Becomes an error under COR-1599.
  mastra
    .getLogger()
    ?.warn(
      `Evented workflows and agents aren't supported on several processes with this setup: ${missing}. See ${DOCS_URL}`,
    );
}

/** Why the signals of an evented agent's run are not kept where every process reads them. */
export type UnsharedAgentSignalsReason = 'no-memory-thread' | 'unsupported-memory-storage' | 'unshared-memory-storage';

const UNSHARED_AGENT_SIGNALS_REASONS: Record<UnsharedAgentSignalsReason, string> = {
  'no-memory-thread': 'the run has no memory, thread or resourceId, so its signals stay in the process that started it',
  'unsupported-memory-storage': "the agent's memory storage doesn't keep pending signals",
  'unshared-memory-storage': "the agent's memory storage keeps pending signals in this process only",
};

/**
 * Signals sent to a running evented agent reach steps in another process only
 * through memory storage that every process shares. Logs once per Mastra
 * instance, apart from {@link warnUnsupportedEventedSetup} so that one does
 * not hide this, when the pubsub reaches other processes and a run keeps its
 * signals in this process. Such a signal only reaches the run when the
 * process holding it runs the step.
 */
export function warnUnsharedAgentSignals(mastra: Mastra, reason: UnsharedAgentSignalsReason): void {
  if (warnedSignalHosts.has(mastra) || process.env.MASTRA_DISABLE_EVENTED_SETUP_WARNING === 'true') return;
  if (!reachesOtherProcesses(mastra.pubsub)) return;
  const missing = UNSHARED_AGENT_SIGNALS_REASONS[reason];

  warnedSignalHosts.add(mastra);
  mastra
    .getLogger()
    ?.warn(
      `Signals sent to running evented agents aren't supported on several processes with this setup: ${missing}. See ${DOCS_URL}`,
    );
}

/**
 * An evented agent's steps append their stream frames to the run's log in the
 * server cache, which also holds the run's ownership record. With a cache each
 * process keeps to itself, a step in another process publishes its frames
 * unnumbered, so `observe(runId, { offset })` can't skip them, and another
 * process can't observe or stop the run. Logs once per Mastra instance, apart
 * from {@link warnUnsupportedEventedSetup} so that one does not hide this.
 *
 * Called when an evented agent is registered, in every process that can run
 * its steps, including dedicated workers that never start a run.
 */
export function warnProcessLocalServerCache(mastra: Mastra): void {
  if (warnedCacheHosts.has(mastra) || process.env.MASTRA_DISABLE_EVENTED_SETUP_WARNING === 'true') return;
  const pubsub = mastra.pubsub;
  // A configured CachingPubSub keeps the run logs in its own cache, so `cache` on Mastra doesn't apply.
  const wrapped = pubsub instanceof CachingPubSub;
  const cache = wrapped ? pubsub.getCache() : mastra.serverCache;
  if (!keepsRunLogsInProcess(pubsub, cache)) return;

  const problem = wrapped
    ? `the configured CachingPubSub keeps run logs in an InMemoryServerCache, which only this process reads. Give that CachingPubSub a server cache every process shares`
    : `the server cache is an InMemoryServerCache, which only this process reads. Set \`cache\` on Mastra to a server cache every process shares`;
  warnedCacheHosts.add(mastra);
  mastra
    .getLogger()
    ?.warn(
      `Evented agents aren't supported on several processes with this setup: ${problem}, such as RedisServerCache. See ${DOCS_URL}`,
    );
}
