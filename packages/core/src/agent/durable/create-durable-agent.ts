/**
 * Factory function to create a DurableAgent that wraps an existing Agent.
 * The factory creates a DurableAgent instance with resumable streams.
 */

import type { MastraServerCache } from '../../cache/base';
import type { PubSub } from '../../events/pubsub';
import type { ShouldPersistSnapshotFn } from '../../workflows/types';
import type { Agent } from '../agent';

import { DurableAgent } from './durable-agent';
import type { DurableAgentConfig } from './types';

/**
 * Options for createDurableAgent factory function.
 */
export interface CreateDurableAgentOptions<
  TAgentId extends string = string,
  TTools extends Record<string, any> = Record<string, any>,
  TOutput = undefined,
> {
  /** The Agent to wrap with durable execution capabilities */
  agent: Agent<TAgentId, TTools, TOutput>;

  /** Optional ID override (defaults to agent.id) */
  id?: TAgentId;

  /** Optional name override (defaults to agent.name) */
  name?: string;

  /**
   * Cache instance for storing stream events.
   * Enables resumable streams - clients can disconnect and reconnect
   * without missing events.
   *
   * - If not provided: Inherits from Mastra instance, or uses InMemoryServerCache
   * - If provided: Uses the provided cache backend (e.g., Redis)
   * - If set to `false`: Disables caching (streams are not resumable)
   */
  cache?: MastraServerCache | false;

  /**
   * PubSub instance for streaming events.
   * Optional - if not provided, defaults to EventEmitterPubSub.
   */
  pubsub?: PubSub;

  /** Maximum steps for agentic loop */
  maxSteps?: number;

  /**
   * Auto-cleanup timer for durable stream state (ms).
   * Set to `0` to disable auto-cleanup. Defaults to `30_000` (30 seconds).
   */
  cleanupTimeoutMs?: number;

  /**
   * Overrides the snapshot-persistence policy for the agent's durable
   * workflows. By default `pending | paused | suspended` snapshots are always
   * persisted (required for human-in-the-loop `resume()`), and `running`
   * checkpoints are persisted only when the Mastra instance sets
   * `recovery: { durableAgents: 'auto' }`. See
   * {@link DurableAgentConfig.shouldPersistSnapshot} for caveats.
   */
  shouldPersistSnapshot?: ShouldPersistSnapshotFn;

  /**
   * How the agent's new runs are stored (`1` or `2`). See
   * {@link DurableAgentConfig.storageVersion}.
   *
   * @default Mastra's `durable.storageVersion`, else 1
   * @experimental
   */
  storageVersion?: 1 | 2;

  /**
   * Per-topic opt-out of the replay cache.
   *
   * Return `false` to publish a topic straight through to the underlying
   * PubSub without recording it in the cache. Subscribers of that topic then
   * receive live events only and cannot resume from an offset. Use this to
   * trade replay for minimum publish latency on hot topics when the cache is
   * remote (e.g. cross-region Redis). Run-local topics are always excluded,
   * regardless of this option.
   */
  shouldCache?: (topic: string) => boolean;
}

/**
 * Create a DurableAgent that wraps an existing Agent.
 *
 * Wrapping does not change the wrapped Agent's direct runs, including runs already
 * in flight. Without explicit stream settings, the wrapper shares the Agent's
 * stream bus; pubsub, cache, cleanupTimeoutMs, and shouldCache overrides apply
 * only to the wrapper's runs. Evented wrapper runs use Mastra's shared run log
 * without changing the wrapped Agent's native stream routing.
 *
 * @param options - Configuration options
 * @returns A DurableAgent instance
 *
 * @deprecated Use `new Agent({ ..., durable: { executionEngine: 'default' } })`. The `durable`
 * option also takes `pubsub`, `cache`, `maxSteps`, `cleanupTimeoutMs`, `shouldCache`,
 * `shouldPersistSnapshot` and `storageVersion`.
 *
 * @example
 * ```typescript
 * const agent = new Agent({
 *   id: 'my-agent',
 *   name: 'My Agent',
 *   instructions: 'You are helpful',
 *   model: 'openai/gpt-6.2-sol',
 *   durable: { executionEngine: 'default' },
 * });
 *
 * const mastra = new Mastra({
 *   agents: { myAgent: agent },
 *   storage: new LibSQLStore({ id: 'mastra-storage', url: 'file:./mastra.db' }),
 * });
 * ```
 */
export function createDurableAgent<
  TAgentId extends string = string,
  TTools extends Record<string, any> = Record<string, any>,
  TOutput = undefined,
>(options: CreateDurableAgentOptions<TAgentId, TTools, TOutput>): DurableAgent<TAgentId, TTools, TOutput> {
  const {
    agent,
    id,
    name,
    cache,
    pubsub,
    maxSteps,
    cleanupTimeoutMs,
    shouldCache,
    shouldPersistSnapshot,
    storageVersion,
  } = options;

  return new DurableAgent({
    agent,
    id,
    name,
    cache,
    pubsub,
    maxSteps,
    cleanupTimeoutMs,
    shouldCache,
    shouldPersistSnapshot,
    storageVersion,
  } as DurableAgentConfig<TAgentId, TTools, TOutput>);
}

/**
 * Check if an object is a DurableAgent
 */
export function isDurableAgent(obj: any): obj is DurableAgent {
  return obj instanceof DurableAgent;
}

/**
 * Alias for isDurableAgent for backwards compatibility
 * @deprecated Use isDurableAgent instead
 */
export const isLocalDurableAgent = isDurableAgent;

// Re-export types for convenience
export type { DurableAgentConfig, DurableAgentStreamOptions, DurableAgentStreamResult } from './types';

// Backwards compatibility type aliases
export type LocalDurableAgent<
  TAgentId extends string = string,
  TTools extends Record<string, any> = Record<string, any>,
  TOutput = undefined,
> = DurableAgent<TAgentId, TTools, TOutput>;
