/**
 * Which `tool-call` chunks of one stream a reader shows: the rule `MastraModelOutput` applies to the run it reads, and
 * a thread follower applies to a stream its producers wrote, so both show a call once.
 *
 * A call is shown once per attempt. A model retry or fallback starts a new attempt with a new `step-start` before the
 * previous step finished, and its calls replace the calls of the failed attempt under the same id: the failure itself
 * may never reach the stream. A call whose input streams again (`tool-call-input-streaming-start`) in the same attempt
 * is a retried call too. A later step that reuses an id makes a separate call, so a `step-finish` ends the attempt,
 * except one with reason `retry` or `error`, which closes a failed attempt whose calls a retry can still replace.
 */
export class ToolCallRepeats {
  /** Recorded calls a retry's call under the same id replaces. */
  #replaceable = new Set<string>();
  /** Calls recorded since the last accepted step; only these can be repeated or replaced. */
  #attempt = new Set<string>();
  /** Calls recorded since a `step-start` that no `step-finish` has closed, or `undefined` when no step is open. */
  #openStep: string[] | undefined;

  /** A `step-start`. An open step it interrupts was a failed attempt, whose calls the new attempt may replace. */
  stepStart(): void {
    for (const id of this.#openStep ?? []) this.#replaceable.add(id);
    this.#openStep = [];
  }

  /** A `tool-call-input-streaming-start`: input streaming again for a call of this attempt is a retried call. */
  inputStreamingStart(toolCallId: string): void {
    if (this.#attempt.has(toolCallId)) this.#replaceable.add(toolCallId);
  }

  /**
   * A `tool-call`. Returns whether to show it, and whether it replaces an earlier call under its id, which the
   * reader then removes from what it recorded.
   */
  toolCall(toolCallId: string): { show: boolean; replaces: boolean } {
    let replaces = false;
    if (this.#replaceable.delete(toolCallId)) {
      this.#attempt.delete(toolCallId);
      const index = this.#openStep?.lastIndexOf(toolCallId) ?? -1;
      if (index !== -1) this.#openStep!.splice(index, 1);
      replaces = true;
    }
    if (this.#attempt.has(toolCallId)) return { show: false, replaces };
    this.record(toolCallId);
    return { show: true, replaces };
  }

  /** Record a call shown without a `tool-call` chunk of its own, such as one a reader made up for a pending call. */
  record(toolCallId: string): void {
    this.#attempt.add(toolCallId);
    this.#openStep?.push(toolCallId);
  }

  /** A `step-finish`: an accepted step ends the attempt; a retried or failed one leaves its calls replaceable. */
  stepFinish(reason: string | undefined): void {
    if (reason !== 'retry' && reason !== 'error') {
      this.#attempt.clear();
      this.#replaceable.clear();
    }
    this.#openStep = undefined;
  }

  /** Apply the rule to one chunk of the stream. Returns whether a reader shows it. */
  accept(chunk: unknown): boolean {
    const typed = chunk as
      | { type?: string; payload?: { toolCallId?: string; stepResult?: { reason?: string } } }
      | null
      | undefined;
    switch (typed?.type) {
      case 'step-start':
        this.stepStart();
        return true;
      case 'tool-call-input-streaming-start':
        if (typed.payload?.toolCallId !== undefined) this.inputStreamingStart(typed.payload.toolCallId);
        return true;
      case 'tool-call':
        return typed.payload?.toolCallId === undefined || this.toolCall(typed.payload.toolCallId).show;
      case 'step-finish':
        this.stepFinish(typed.payload?.stepResult?.reason);
        return true;
      default:
        return true;
    }
  }

  /** Forget every call, as a reader does when it starts over. */
  reset(): void {
    this.#attempt.clear();
    this.#replaceable.clear();
    this.#openStep = undefined;
  }

  /** The state a reader saves to resume, without the open step, which a resumed reader starts without. */
  serialize(): { replaceableToolCallIds: string[]; attemptToolCallIds: string[] } {
    return { replaceableToolCallIds: [...this.#replaceable], attemptToolCallIds: [...this.#attempt] };
  }

  /** Restore what {@link serialize} saved. */
  restore(state: { replaceableToolCallIds?: string[]; attemptToolCallIds?: string[] }): void {
    this.#replaceable = new Set(state.replaceableToolCallIds ?? []);
    this.#attempt = new Set(state.attemptToolCallIds ?? []);
    this.#openStep = undefined;
  }
}
