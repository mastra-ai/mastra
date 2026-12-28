/** Rejects `waitForNextTask` when its abort signal fires without a reason of its own. */
export class BackgroundTaskWaitAbortedError extends Error {
  constructor() {
    super('Background task wait aborted');
    this.name = 'BackgroundTaskWaitAbortedError';
  }
}
