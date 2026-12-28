import { createHash } from 'node:crypto';
import type { MastraDBMessage } from '@mastra/core/agent';
import { getThreadOMMetadata, setThreadOMMetadata } from '@mastra/core/memory';
import { applyReflectionValuesToThreadMetadata } from '../extracted-values';
import type { StrategyDeps } from './base';
import type { ObservationRunOpts, ObserverOutput } from './types';

// Message IDs alone aren't enough: an assistant can append text or finish a tool under the same ID.
function fingerprint(message: MastraDBMessage) {
  const parts = message.content.parts
    .filter(p => !p.type.startsWith('data-om-'))
    .map(({ providerMetadata, ...part }) => {
      // Sealing for buffering stamps the last part; that is not new input.
      const { mastra, ...metadata }: { mastra?: unknown } =
        ('metadata' in part && part.metadata && typeof part.metadata === 'object' && part.metadata) || {};
      const { sealedAt, ...rest }: { sealedAt?: unknown } = mastra && typeof mastra === 'object' ? mastra : {};
      return { ...part, metadata: { ...metadata, mastra: rest } };
    });
  return createHash('sha256')
    .update(JSON.stringify([message.id, message.createdAt, message.role, parts]))
    .digest('hex');
}

function savedRound(metadata?: Record<string, unknown>) {
  const om = getThreadOMMetadata(metadata);
  if (!om || !('blankRound' in om)) return;
  const round = om.blankRound;
  if (round && typeof round === 'object' && 'recordId' in round && 'messages' in round && Array.isArray(round.messages))
    return { recordId: round.recordId, messages: new Set<unknown>(round.messages) };
}

/** One observation cycle. Never infer prior coverage from a round written while this model was running. */
export class BlankRounds {
  private prior = new Map<string, Set<unknown>>();
  private accepted = new Map<string, number>();
  constructor(
    private deps: StrategyDeps,
    private opts: ObservationRunOpts,
  ) {}
  async waiting(threadId: string, messages: MastraDBMessage[], metadata?: Record<string, unknown>) {
    const round = savedRound(metadata);
    if (!round || round.recordId !== this.opts.record.id) return false;
    this.prior.set(threadId, round.messages);
    if (this.opts.force) return false;
    const fresh = messages.filter(m => !round.messages.has(fingerprint(m)));
    return (
      fresh.length < messages.length &&
      (await this.deps.tokenCounter.countMessagesAsync(fresh)) < this.deps.messageThreshold(this.opts.record)
    );
  }
  async select(threadId: string, messages: MastraDBMessage[], result: ObserverOutput) {
    const prior = this.prior.get(threadId);
    if (!result.blankRound && !prior) return messages;
    let count = messages.length;
    if (result.blankRound && !this.opts.force) {
      count = 0;
      while (count < messages.length && prior?.has(fingerprint(messages[count]!))) count++;
      // A timestamp cursor must never jump over new input.
      if (count && count < messages.length) {
        const next = messages.slice(count).reduce((min, m) => Math.min(min, +m.createdAt), Infinity);
        const cut = messages.slice(0, count).findIndex(m => +m.createdAt >= next);
        if (cut >= 0) count = cut;
      }
    }
    const remaining = messages.slice(count).map(fingerprint);
    this.opts.abortSignal?.throwIfAborted();
    await this.deps.storage.updateThreadMetadata({
      id: threadId,
      update: thread => {
        this.opts.abortSignal?.throwIfAborted();
        const metadata = result.blankRound
          ? applyReflectionValuesToThreadMetadata(
              thread.metadata,
              result.extractors ?? this.deps.observationConfig.extractors,
              result.extractedValues,
            )
          : thread.metadata;
        const next = setThreadOMMetadata(metadata, {});
        const om = getThreadOMMetadata(next)!;
        if (remaining.length) Object.assign(om, { blankRound: { recordId: this.opts.record.id, messages: remaining } });
        else if ('blankRound' in om) delete om.blankRound;
        if (result.blankRound) {
          if (result.threadTitle) om.threadTitle = result.threadTitle;
          if (result.currentTask) om.currentTask = result.currentTask;
          if (result.suggestedContinuation) om.suggestedResponse = result.suggestedContinuation;
        }
        return next;
      },
    });
    if (result.blankRound && count) this.accepted.set(threadId, count);
    return messages.slice(0, count);
  }
  warn() {
    for (const [threadId, messageCount] of this.accepted)
      console.warn('OM accepted messages without notes after blank Observer replies', {
        recordId: this.opts.record.id,
        threadId,
        messageCount,
      });
  }
}
