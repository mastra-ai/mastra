import type { MastraClient, ProcessAgentThreadStreamOptions, SubscribeAgentThreadParams } from '@mastra/client-js';

type ClientAgent = ReturnType<MastraClient['getAgent']>;

export type PlatformThreadChunk = Parameters<ProcessAgentThreadStreamOptions<true>['onChunk']>[0];
export type PlatformSendMessageInput = Parameters<ClientAgent['sendMessage']>[0];
export type PlatformSendSignalInput = Parameters<ClientAgent['sendSignal']>[0];
export type PlatformToolApprovalInput = Parameters<ClientAgent['sendToolApproval']>[0];
export type PlatformAbortThreadInput = Parameters<ClientAgent['abortThread']>[0];
export interface PlatformThreadSubscription extends Response {
  processDataStream: (options: ProcessAgentThreadStreamOptions<true>) => Promise<void>;
  abort: (options?: Pick<PlatformAbortThreadInput, 'clearPendingSignals'>) => Promise<boolean>;
  unsubscribe: () => void;
}

/** Remote conversation controls, separate from the local Agent execution APIs. */
export class PlatformAgentConversation {
  readonly #agent: ClientAgent;

  constructor(agent: ClientAgent) {
    this.#agent = agent;
  }

  /** Starts a background turn. Disconnecting an observer does not stop the run. */
  sendMessage(input: PlatformSendMessageInput): ReturnType<ClientAgent['sendMessage']> {
    return this.#agent.sendMessage(input);
  }

  /**
   * Sends a signal into one of the agent's threads: it reaches the run in progress, or follows
   * `ifIdle` when the thread is idle (wake starts a turn, persist keeps it for the next one).
   */
  sendSignal(input: PlatformSendSignalInput): ReturnType<ClientAgent['sendSignal']> {
    return this.#agent.sendSignal(input);
  }

  /**
   * Watches a live thread, including run outcomes. Requires a signed user session on the Platform.
   * Request `withInitialHistory` to hydrate stored messages on connection and reconnection.
   * `unsubscribe()` detaches the observer; `abortThread()` explicitly stops execution.
   */
  subscribeToThread(params: Omit<SubscribeAgentThreadParams, 'withRunStatus'>): Promise<PlatformThreadSubscription> {
    return this.#agent.subscribeToThread({ ...params, withRunStatus: true });
  }

  /** Approves or declines one pending tool call and resumes the background run. */
  sendToolApproval(input: PlatformToolApprovalInput): ReturnType<ClientAgent['sendToolApproval']> {
    return this.#agent.sendToolApproval(input);
  }

  /** Stops the thread's run. Pass `expectedRunId` to avoid stopping a newer turn. */
  abortThread(input: PlatformAbortThreadInput): ReturnType<ClientAgent['abortThread']> {
    return this.#agent.abortThread(input);
  }

  /** Pending suspensions, including tool approvals, for the caller's threads. */
  listSuspendedRuns(
    params?: Parameters<ClientAgent['listSuspendedRuns']>[0],
  ): ReturnType<ClientAgent['listSuspendedRuns']> {
    return this.#agent.listSuspendedRuns(params);
  }
}
