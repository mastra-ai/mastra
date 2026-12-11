import { randomUUID } from 'node:crypto';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider-v7';

/** Chat SDKs without a visible-reasoning field still retain the gateway's reasoning stream. */
export class GatewayReasoning {
  private fragments: string[] = [];
  private emit?: (text: string) => void;
  private drain?: () => Promise<void>;
  private cancelled = false;
  private sources = new Map<string, { type: 'source'; sourceType: 'url'; id: string; url: string; title?: string }>();

  constructor(private visibleReasoning = true) {}

  source(value: { url?: string; title?: string }): void {
    if (typeof value.url !== 'string' || !/^https?:\/\//.test(value.url) || this.sources.has(value.url)) return;
    this.sources.set(value.url, {
      type: 'source',
      sourceType: 'url',
      id: randomUUID(),
      url: value.url,
      ...(value.title ? { title: value.title } : {}),
    });
  }

  write(text: string): void {
    if (this.cancelled || !this.visibleReasoning) return;
    if (this.emit) this.emit(text);
    else this.fragments.push(text);
  }

  waitForDrain(): Promise<void> {
    return this.drain?.() ?? Promise.resolve();
  }

  generate<T extends { content: Array<{ type: string }> }>(result: T) {
    const text = this.fragments.join('');
    const urls = new Set(result.content.flatMap(part => (part.type === 'source' && 'url' in part ? [part.url] : [])));
    return {
      ...result,
      content: [
        ...(text ? [{ type: 'reasoning' as const, text }] : []),
        ...result.content,
        ...[...this.sources.values()].filter(source => !urls.has(source.url)),
      ],
    };
  }

  stream(stream: ReadableStream<LanguageModelV4StreamPart>): ReadableStream<LanguageModelV4StreamPart> {
    const reader = stream.getReader();
    let controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>;
    let reading = false;
    let started = false;
    let closed = false;
    let reasoningId: string | undefined;
    let sequence = 0;
    let release: (() => void) | undefined;
    const sourceUrls = new Set<string>();
    const flushSources = () => {
      for (const source of this.sources.values())
        if (!sourceUrls.has(source.url)) {
          controller.enqueue(source);
          sourceUrls.add(source.url);
        }
    };
    const enqueueReasoning = (
      part: Extract<LanguageModelV4StreamPart, { type: 'reasoning-start' | 'reasoning-delta' | 'reasoning-end' }>,
    ) => {
      controller.enqueue(part);
    };
    const endReasoning = () => {
      if (reasoningId) enqueueReasoning({ type: 'reasoning-end', id: reasoningId });
      reasoningId = undefined;
    };
    const emit = (text: string) => {
      if (!started) {
        this.fragments.push(text);
        return;
      }
      if (!reasoningId) {
        reasoningId = `mastra-gateway-reasoning-${sequence++}`;
        enqueueReasoning({ type: 'reasoning-start', id: reasoningId });
      }
      enqueueReasoning({ type: 'reasoning-delta', id: reasoningId, delta: text });
    };
    const flush = () => {
      const pending = this.fragments;
      this.fragments = [];
      pending.forEach(emit);
    };
    const read = async () => {
      if (reading || closed) return;
      reading = true;
      try {
        const item = await reader.read();
        if (closed) return;
        if (item.done) {
          started = true;
          flush();
          endReasoning();
          flushSources();
          closed = true;
          release?.();
          controller.close();
          return;
        }
        if (item.value.type === 'stream-start') {
          controller.enqueue(item.value);
          started = true;
          flush();
        } else {
          started = true;
          flush();
          if (['text-start', 'tool-input-start', 'finish', 'error'].includes(item.value.type)) endReasoning();
          if (item.value.type === 'source' && item.value.sourceType === 'url') sourceUrls.add(item.value.url);
          if (item.value.type === 'finish') flushSources();
          controller.enqueue(item.value);
        }
        reading = false;
        if ((controller.desiredSize ?? 0) > 0) void read();
      } catch (error) {
        if (!closed) {
          closed = true;
          release?.();
          controller.error(error);
        }
      }
    };
    return new ReadableStream<LanguageModelV4StreamPart>({
      start: output => {
        controller = output;
        this.emit = emit;
        this.drain = () =>
          started && !closed && (controller.desiredSize ?? 0) <= 0
            ? new Promise<void>(resolve => {
                release = resolve;
              })
            : Promise.resolve();
      },
      pull() {
        if ((controller.desiredSize ?? 0) > 0) {
          release?.();
          release = undefined;
        }
        void read();
      },
      cancel: reason => {
        closed = true;
        this.cancelled = true;
        release?.();
        return reader.cancel(reason);
      },
    });
  }
}
