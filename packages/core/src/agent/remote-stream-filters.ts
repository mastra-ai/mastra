import { ToolCallRepeats } from '../stream/base/tool-call-repeats';

/** How many ended streams a thread subscription remembers. A late or replayed part of one of them is ignored. */
export const ENDED_STREAM_IDS_KEPT = 1_000;

/**
 * What a thread subscription keeps per stream that other processes write to its thread: which streams ended, so a
 * late or replayed part of one takes no effect, and per open or parked stream which tool calls a reader shows.
 *
 * A subscription can follow a thread for as long as the thread is used, so both stay bounded: an ended stream's
 * tracker is dropped when it ends, and only the latest {@link ENDED_STREAM_IDS_KEPT} ended streams are remembered. A
 * parked stream is not ended: it continues after a resume, and its tracker still drops a call it already showed.
 *
 * @internal
 */
export class RemoteStreamFilters {
  /** Ended streams, oldest first. */
  readonly #ended = new Set<string>();
  readonly #repeats = new Map<string, ToolCallRepeats>();
  /** Per open or parked stream, the held suspension parts already shown (see `ProducedThreadPart.heldPartKey`). */
  readonly #heldParts = new Map<string, Set<string>>();

  /** Whether `streamId` ended, or a tripwire part closed it, among the streams remembered. */
  isEnded(streamId: string): boolean {
    return this.#ended.has(streamId);
  }

  /**
   * Whether a reader shows `part` of `streamId`: a tool call the stream already showed is dropped, and so is a held
   * suspension part written again under the same `heldPartKey`.
   */
  accept(streamId: string, part: unknown, heldPartKey?: string): boolean {
    if (heldPartKey !== undefined) {
      let seen = this.#heldParts.get(streamId);
      if (!seen) this.#heldParts.set(streamId, (seen = new Set()));
      if (seen.has(heldPartKey)) return false;
      seen.add(heldPartKey);
    }
    let repeats = this.#repeats.get(streamId);
    if (!repeats) this.#repeats.set(streamId, (repeats = new ToolCallRepeats()));
    return repeats.accept(part);
  }

  /** `streamId` takes no more parts: remember it as ended and drop its tracker. */
  end(streamId: string): void {
    this.#ended.delete(streamId);
    this.#ended.add(streamId);
    if (this.#ended.size > ENDED_STREAM_IDS_KEPT) this.#ended.delete(this.#ended.values().next().value!);
    this.#repeats.delete(streamId);
    this.#heldParts.delete(streamId);
  }

  /** Drop the tracker of a stream that ended without an end this subscription records (its lease lapsed). */
  forget(streamId: string): void {
    this.#repeats.delete(streamId);
    this.#heldParts.delete(streamId);
  }

  /** How many ended streams are remembered and how many trackers are kept. For tests. */
  get sizes(): { ended: number; tracked: number } {
    return { ended: this.#ended.size, tracked: this.#repeats.size };
  }
}
