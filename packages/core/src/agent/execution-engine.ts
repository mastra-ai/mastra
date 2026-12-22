import type { PubSub } from '../events/pubsub';
import type { IMastraLogger } from '../logger';
import type { Mastra } from '../mastra';
import type { MastraMemory } from '../memory/memory';
import type { ExtendedRunRegistry } from './durable/run-registry';
import type { SignalRunAdmissionStore } from './durable/thread-admission';
import type { AgentStreamBus } from './streams/bus';
import type { AgentRunRecord } from './streams/run-records';

/** The resource and thread a run belongs to, which the server authorizes callers against. */
export interface AgentRunOwner {
  resourceId?: string;
  threadId?: string;
}

/**
 * Where an agent's run frames and run records live: its stream bus (undefined when streams are
 * off) and whether its runs publish on Mastra's shared log.
 */
export interface AgentRunLog {
  bus: AgentStreamBus | undefined;
  usesSharedRunLog: boolean;
}

/** A lookup of one request-context value a suspended run saved. */
export interface SuspendedRequestContextLookup {
  /** The Mastra the agent is registered on, if any. */
  mastra: Mastra | undefined;
  /** The agent's pubsub, which records the runs that were aborted. */
  pubsub: PubSub | undefined;
  /** The agent, read after the storage await so a renamed agent is checked by its current id. */
  agent: { id: string; name: string };
  runId: string;
  key: string;
}

/**
 * How an agent runs: in-process without checkpoints (plain), or on a durable workflow
 * engine (default or evented). Engines are hostless: they take explicit inputs and return
 * outcomes, and never hold or call back into the Agent.
 *
 * This module only has type imports, so it always finishes loading before an engine extends it.
 */
export abstract class AgentExecutionEngine {
  constructor(
    protected readonly id: string,
    protected mastra?: Mastra,
  ) {}

  registerMastra(mastra: Mastra): void {
    this.mastra = mastra;
  }

  /** Whether runs execute on a checkpointed workflow engine. */
  abstract get durable(): boolean;

  /** Whether run frames are published by workers on Mastra's shared log. Only asked once registered. */
  abstract usesSharedRunLog(logger: IMastraLogger): boolean;

  /**
   * Whether a run's executor can live in another process than the stream that started it. A
   * thread abort then also asks the executor to stop, and looks up the thread's lease owner when
   * no run here answered.
   */
  abstract get abortsRemoteExecutors(): boolean;

  /** Abort the controller this process holds for a run it executes. Returns whether it holds one. */
  abstract abortLocalExecution(
    runId: string,
    registry: ExtendedRunRegistry | undefined,
    mastra: Mastra | undefined,
  ): boolean;

  /** Whether aborting a run's local controller confirms that its executor stopped. */
  abstract confirmsLocalAbort(logger: IMastraLogger): boolean;

  /** Owner of a run this process tracks, or undefined. */
  abstract getRunOwner(runId: string, registry: ExtendedRunRegistry | undefined): AgentRunOwner | undefined;

  /**
   * Owner of a run whose replay history is still retained, given the owner this process tracks
   * for it. Undefined when the engine keeps no replay history. Rejects when the shared record
   * cannot be read.
   */
  abstract getReplayOwner(
    agentId: string,
    runId: string,
    localOwner: AgentRunOwner | undefined,
    runLog: AgentRunLog,
  ): Promise<AgentRunOwner | undefined>;

  /** The shared ownership record of a run. Rejects when the record cache cannot be read. */
  abstract getRunRecord(agentId: string, runId: string, runLog: AgentRunLog): Promise<AgentRunRecord | undefined>;

  /** The value of `key` in the request context a suspended run saved, or undefined. */
  abstract getSuspendedRequestContextValue(lookup: SuspendedRequestContextLookup): Promise<unknown>;

  /**
   * Whether runs of this agent may keep their signals in storage. `admission` reads `threadAdmissionStore`. Without
   * a promise once that is known; a promise while the admission answer is still resolving.
   */
  abstract mayStoreSignals(
    logger: IMastraLogger,
    admission: () => SignalRunAdmissionStore | undefined | Promise<SignalRunAdmissionStore | undefined>,
  ): boolean | Promise<boolean>;

  /**
   * Decides between the two ways this agent's runs hold a thread: `admitted`, with the store that admits them, when
   * this engine admits them, so they hold no thread lease; `leased` otherwise, as for every run that takes the lease.
   * `admission` reads `threadAdmissionStore`; `leased` runs without waiting where its answer is known, and is told
   * when the answer could not be had.
   */
  abstract admittedOrLeased<T>(
    admission: () => SignalRunAdmissionStore | undefined | Promise<SignalRunAdmissionStore | undefined>,
    admitted: (store: SignalRunAdmissionStore) => T | Promise<T>,
    leased: (lookupFailed?: boolean) => T | Promise<T>,
  ): T | Promise<T>;

  /**
   * The memory store that admits this agent's runs to their threads, or `undefined` when they take the thread lease.
   * `memory` is the agent's memory instance; `resolveMemory` resolves it with Mastra's storage. `buses` reads
   * the buses the agent's runs use besides Mastra's (its pubsub and its run stream bus) at the time of the call.
   * A settled answer is returned without a promise; until then every caller gets the pending one. Read-only calls
   * are never admitted, whatever this answers.
   */
  abstract threadAdmissionStore(
    memory: MastraMemory | undefined,
    resolveMemory: () => Promise<MastraMemory | undefined>,
    buses: () => (PubSub | undefined)[],
  ): SignalRunAdmissionStore | undefined | Promise<SignalRunAdmissionStore | undefined>;
}
