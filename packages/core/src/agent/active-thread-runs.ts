import { createRecentRequests } from './recent-requests';

/**
 * The run holding each thread, with the input that run was given.
 *
 * The input belongs to one hold of the thread, not to the run ID: a caller can choose a run ID and use it again, and
 * the later run was not given the earlier run's input. So the input is dropped whenever the thread is released or
 * passes to another run.
 */
export class ActiveThreadRuns extends Map<string, string> {
  /** By thread key, then signal ID: the content of each signal the thread's run was given. */
  readonly #inputs = new Map<string, ReturnType<typeof createRecentRequests<string>>>();

  override set(key: string, runId: string): this {
    if (this.get(key) !== runId) this.#inputs.delete(key);
    return super.set(key, runId);
  }

  override delete(key: string): boolean {
    this.#inputs.delete(key);
    return super.delete(key);
  }

  override clear(): void {
    this.#inputs.clear();
    super.clear();
  }

  /** Records a signal as input of `runId`, if that run holds the thread. */
  recordInput(key: string, runId: string, signalId: string, content: string): void {
    if (this.get(key) !== runId) return;
    let inputs = this.#inputs.get(key);
    if (!inputs) this.#inputs.set(key, (inputs = createRecentRequests<string>()));
    // Set again at the end of the order, so the oldest input is the one evicted.
    inputs.delete(signalId);
    inputs.set(signalId, content);
  }

  /** Whether the thread's run was given this signal with this content. */
  hasInput(key: string, signalId: string, content: string): boolean {
    return this.#inputs.get(key)?.get(signalId) === content;
  }

  forgetInput(key: string, signalId: string): void {
    this.#inputs.get(key)?.delete(signalId);
  }
}
