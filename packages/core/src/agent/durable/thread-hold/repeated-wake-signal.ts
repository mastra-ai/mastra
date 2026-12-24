import type { MastraDBMessage } from '../../../memory/types';
import { mastraDBMessageToSignal } from '../../signals';
import type { CreatedAgentSignal } from '../../signals';
import { signalContentKey } from '../../thread-stream-runtime';
import type { SignalRunAdmissionStore } from './thread-store-lookup';

/**
 * The signal a run was woken for, while that run waits for its thread. A sender that gave up waiting may send the
 * signal again, to the run that has the thread.
 */
export class RepeatedWakeSignal {
  /** Copies accepted up to here don't count: they belong to an earlier turn, or to a run that failed. */
  #ignoredUntil: Date | undefined;

  constructor(
    private readonly store: SignalRunAdmissionStore,
    private readonly threadId: string,
    private readonly signal: CreatedAgentSignal,
  ) {
    this.#ignoredUntil = signal.acceptedAt;
  }

  /**
   * Whether the run that just left the thread took a later copy of the signal and did not fail. A stopped run counts:
   * a stop must not start its message again.
   * @param endStatus - How that run ended, or `undefined` when its end was not heard
   */
  async wasTakenBy(endStatus: string | undefined): Promise<boolean> {
    const { messages } = await this.store.listMessagesById({ messageIds: [this.signal.id] });
    // A copy that still waits in a queue was read by no run.
    const saved = messages.find(message => message.threadId === this.threadId && message.role === 'signal');
    if (!saved || !this.#ignoredUntil) return false;

    const copy = mastraDBMessageToSignal(saved);
    if (!copy.acceptedAt || copy.acceptedAt <= this.#ignoredUntil) return false;
    if (signalContentKey(copy) !== signalContentKey(this.signal)) return false;

    const failed = endStatus ? endStatus === 'failed' : !(await hasAnswerAfter(this.store, this.threadId, saved));
    if (failed) this.#ignoredUntil = copy.acceptedAt;
    return !failed;
  }
}

/** Answering twice is better than not at all, so a run that saved no answer, or an error, counts as failed. */
export async function hasAnswerAfter(
  store: Pick<SignalRunAdmissionStore, 'listMessages'>,
  threadId: string,
  saved: MastraDBMessage,
): Promise<boolean> {
  const { messages } = await store.listMessages({
    threadId,
    perPage: false,
    filter: { dateRange: { start: saved.createdAt } },
    orderBy: { field: 'createdAt', direction: 'ASC' },
  });

  const later = messages.slice(messages.findIndex(message => message.id === saved.id) + 1);
  const start = later.findIndex(message => message.role === 'assistant');
  if (start === -1) return false;

  // Its reply can be several messages. The next message of another role starts a new turn.
  const reply = later.slice(start);
  const end = reply.findIndex(message => message.role !== 'assistant');
  const last = reply.at(end === -1 ? -1 : end - 1)!;
  return !last.content.parts.some(part => part.type === 'error');
}
