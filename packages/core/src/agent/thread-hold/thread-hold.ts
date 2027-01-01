import type { PubSub } from '../../events/pubsub';
import type { Agent } from '../agent';
import type { EnteringRun, ThreadTurnMode } from '../durable/thread-hold/thread-turn';
import type { CreatedAgentSignal } from '../signals';
import type { ThreadSignalsStore } from '../stored-signals';
import type { AgentThreadStreamRuntime } from '../thread-stream-runtime';
import type { AgentSignalActiveBehavior, SendAgentSignalAccepted } from '../types';
import type { CallMemory } from './call-memory';

/** A promise only until storage has answered. Rejects when it can't be asked. */
export type PickedThreadHold = ThreadHold | Promise<ThreadHold>;

/** How an agent's runs hold one thread. The agent's execution engine picks the class. */
export interface ThreadHold {
  /**
   * Whether runs on this thread take the legacy thread lease, which the runtime renews and releases.
   * Not an `instanceof` check, because a hold can come from another copy of this package.
   */
  readonly usesLease: boolean;
  /** Where queued messages wait, for any server to answer. Without it they wait in the process that queued them. */
  readonly signalsStore?: ThreadSignalsStore;

  /** The run on the thread that still executes or is parked. */
  activeRun(): Promise<string | undefined>;
  /** The run a queued message waits for. One parked until the next message is not one: that message answers it. */
  runAhead(): Promise<string | undefined>;
  /** The run on the thread that executes now, not one that is parked or crashed. Rejects when it can't be read. */
  liveRun(): Promise<string | undefined>;
  /** The run a "stop" from this server should reach. Rejects when it can't be read. */
  runToStop(): Promise<string | undefined>;
  /** The run that storage names on the thread, whatever its state, if the thread belongs to the resource. */
  storedRun(): Promise<string | undefined>;
  /** The run that is parked on the thread in storage. Its server may be gone. */
  parkedRun(): Promise<string | undefined>;
  /** Whether a run that another server announced has the thread now. */
  holdsThread(run: AnnouncedRun): Promise<boolean>;

  /**
   * Gives a message to the run on the thread, on whichever server it is. Resolves `undefined` when no run took it.
   * Returns `undefined` for a lease: there, the start that tries to take it finds out.
   */
  sendToHolder(message: ThreadMessage): Promise<HolderAnswer | undefined> | undefined;
  /** Waits until a run of another server ends or gives up the thread. */
  waitForRun(runId: string, untilSuspended?: boolean): Promise<'ended' | 'suspended'>;
  /** Waits in the background until the thread is free. Resolves `false` when a live server starts what waits on it. */
  leavesSilently?(runId: string): Promise<boolean>;

  /**
   * Reserves the thread for a run about to start here. Without a lease, the run only takes it when it enters.
   * `fromOwner` is the owner the lease is taken over from.
   */
  reserve(runId: string, fromRunId?: string, fromOwner?: string): Promise<{ acquired: boolean; owner?: string }>;
  /** For a run that must take the thread before it reads it. `undefined` when it takes a lease. */
  entryFor(run: EnteringRun, mode: ThreadTurnMode): Promise<ThreadEntry | undefined>;
  /** `owner` is the owner of the lease. */
  giveBack(runId: string, owner?: string): void;
}

export interface HeldThread {
  pubsub: PubSub;
  key: string;
  threadId: string;
  resourceId?: string;
}

export interface ThreadEntry {
  hold: ThreadHold;
  /** Resolves once the thread is this run's, with whether another run had it first. */
  enter(): Promise<boolean>;
  /** Gives the thread back when the run entered and then failed before it started. */
  leave(): Promise<void>;
  /** Makes turns that wait for the thread look at it again, when the run is not registered to announce its end. */
  wakeWaitingTurns(): Promise<void>;
}

export interface AnnouncedRun {
  runId: string;
  agentId?: string;
  /** Announced with a run claim. Runs on the lease may have none. */
  hasClaim: boolean;
  /** Announced that its signals are in storage. A read-only run's never are. */
  storesSignals: boolean;
}

export interface ThreadMessage {
  signal: CreatedAgentSignal;
  scopes?: readonly string[];
  /** The only run this message may go to. */
  onlyRunId?: string;
  ifActive: AgentSignalActiveBehavior;
  /** The run on the thread, when the caller was just told. */
  holderRunId?: string;
}

/** What became of a message sent while `holderRunId` was on the thread. */
export interface HolderAnswer {
  holderRunId: string;
  accepted: Exclude<SendAgentSignalAccepted<any>, { action: 'wake' }>;
}

export interface ThreadHoldOptions {
  runtime: AgentThreadStreamRuntime;
  thread: HeldThread;
  agent: Agent<any, any, any, any>;
  memory: CallMemory;
}
