import type { PubSub } from '../events/pubsub';
import type { MastraMemory } from '../memory/memory';
import type { RequestContext } from '../request-context';
import type { Agent } from './agent';
import type { AdmissionAnswer } from './durable/thread-admission';
import type { EnteringRun, ThreadTurnMode } from './durable/thread-turn';
import type { CreatedAgentSignal } from './signals';
import type { AgentThreadStreamRuntime } from './thread-stream-runtime';
import type { AgentSignalActiveBehavior, SendAgentSignalAccepted } from './types';

/** How an agent's runs hold one thread. The agent's execution engine picks the class. */
export interface ThreadHold {
  /** Resolves once storage has said how the thread is held. `undefined` when that is known already. */
  settle(): Promise<void> | undefined;
  /** Whether runs take the thread lease. Throws until `settle()` resolved. The hold of a started run never throws. */
  readonly usesLease: boolean;

  /** The run on the thread that still executes or is parked. */
  activeRun(): Promise<string | undefined>;
  /** The run a "stop" from this server should reach. Rejects when it can't be read. */
  runToStop(): Promise<string | undefined>;
  /** Whether a run that another server announced has the thread now. */
  holdsThread(run: AnnouncedRun): Promise<boolean>;

  /**
   * Gives a message to the run on the thread, on whichever server it is. Resolves `undefined` when no run took it.
   * Returns `undefined` for a lease: there, the start that tries to take it finds out.
   */
  sendToHolder(message: ThreadMessage): Promise<HolderAnswer | undefined> | undefined;
  /** Waits until a run of another server ends or gives up the thread. */
  waitForRun(runId: string, untilSuspended?: boolean): Promise<'ended' | 'suspended'>;

  /** Reserves the thread for a run about to start here. Without a lease, the run only takes it when it enters. */
  reserve(runId: string, fromRunId?: string, fromOwner?: string): Promise<{ acquired: boolean; owner?: string }>;
  /** For a run that must take the thread before it reads it. `undefined` when it takes a lease. */
  entryFor(run: EnteringRun, mode: ThreadTurnMode): Promise<ThreadEntry | undefined>;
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
  /** Resolves once the thread is this run's. */
  enter(): Promise<void>;
  /** Gives the thread back when the run entered and then failed before it started. */
  leave(): Promise<void>;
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
  /** Waits for the running turn to end instead of joining it. */
  queued: boolean;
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

/** The legacy way: plain agents, calls without a `resourceId`, and stores that can't hold threads. */
export class LeaseThreadHold implements ThreadHold {
  readonly usesLease = true;

  constructor(private readonly options: Pick<ThreadHoldOptions, 'runtime' | 'thread' | 'agent'>) {}

  settle() {
    return undefined;
  }

  activeRun() {
    return this.runToStop();
  }

  runToStop() {
    const { runtime, thread } = this.options;
    return runtime.getThreadLeaseOwnerRunId(thread.pubsub, thread);
  }

  holdsThread(run: AnnouncedRun): Promise<boolean> {
    const { runtime, thread, agent } = this.options;
    const { runId } = run;
    const hasLease = runtime.hasLiveThreadLease(thread.pubsub, thread.key, runId);

    // Another agent's run can hold the thread through storage. Its claim then says whether it runs.
    const mayUseStorage = run.hasClaim && run.storesSignals;
    if (!mayUseStorage) return hasLease;

    return hasLease.then(async holds => holds || (await runtime.readRunClaimInTime({ agent, runId })) === 'live');
  }

  sendToHolder() {
    return undefined;
  }

  waitForRun(runId: string, untilSuspended?: boolean) {
    const { runtime, thread } = this.options;
    return runtime.waitForRemoteRunToFinish(thread.pubsub, thread.key, runId, untilSuspended);
  }

  reserve(runId: string, fromRunId?: string, fromOwner?: string) {
    const { runtime, thread } = this.options;
    return runtime.acquireOrTransferThreadLease(thread.pubsub, thread.key, runId, fromRunId, fromOwner);
  }

  // A run takes its lease when it registers.
  async entryFor() {
    return undefined;
  }

  giveBack(runId: string, owner?: string) {
    this.options.runtime.giveBackLease(this.options.thread, runId, owner);
  }
}

/** The agent's memory for one call. A memory function runs once, however often it is asked. */
export class CallMemory {
  #loading?: Promise<MastraMemory | undefined>;

  constructor(
    private readonly agent: Pick<Agent<any, any, any, any>, 'getMemory'>,
    readonly requestContext: RequestContext | undefined,
    memory?: MastraMemory,
  ) {
    if (memory) this.#loading = Promise.resolve(memory);
  }

  /** `false` when a memory function would have to run without the request context it may read. */
  get canLoad(): boolean {
    return this.requestContext !== undefined || this.#loading !== undefined;
  }

  load(): Promise<MastraMemory | undefined> {
    if (this.#loading) return this.#loading;

    const loading = this.agent.getMemory({ requestContext: this.requestContext });
    this.#loading = loading;
    // A failure is not kept, so the next caller tries again.
    loading.catch(() => {
      this.#loading = undefined;
    });

    return loading;
  }
}

type StoringAgent = { __threadAdmissionStore?: (memory: CallMemory) => AdmissionAnswer };

/** Whether agent `agentId` holds its threads through storage. False for an agent that `viewer`'s server doesn't know. */
export async function agentUsesStorage(
  agentId: string | undefined,
  viewer: Agent<any, any, any, any>,
  memory: CallMemory,
): Promise<boolean> {
  const isViewer = agentId === undefined || agentId === viewer.id;
  const agent = isViewer ? viewer : findAgent(viewer, agentId);
  if (!agent) return false;

  // The viewer's memory must not answer for another agent.
  const agentMemory = isViewer ? memory : new CallMemory(agent, memory.requestContext);
  try {
    const store = await (agent as StoringAgent).__threadAdmissionStore?.(agentMemory);
    return store !== undefined;
  } catch {
    return true;
  }
}

function findAgent(viewer: Agent<any, any, any, any>, agentId: string): Agent<any, any, any, any> | undefined {
  try {
    return viewer.getMastraInstance?.()?.getAgentById(agentId);
  } catch {
    return undefined;
  }
}
