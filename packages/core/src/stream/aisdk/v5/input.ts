import type { LanguageModelV2StreamPart, SharedV2ProviderMetadata } from '@ai-sdk/provider-v5';
import type { IdGenerator } from '@internal/ai-sdk-v5';
import { generateId as defaultGenerateId } from '@internal/ai-sdk-v5';
import type { RegisteredLogger } from '../../../logger';
import { safeEnqueue, MastraModelInput } from '../../base';
import type { ChunkType } from '../../types';
import { CitationStreamSanitizer } from './citation-markup';
import { convertFullStreamChunkToMastra } from './transform';
import type { StreamPart } from './transform';

type DeltaKind = 'text-delta' | 'reasoning-delta' | 'tool-input-delta';
type CitationState = { sanitizer: CitationStreamSanitizer; metadata?: SharedV2ProviderMetadata };

function mergeMetadata(held: SharedV2ProviderMetadata | undefined, next: SharedV2ProviderMetadata | undefined) {
  if (!held || !next) return next ?? held;
  const merged = { ...held, ...next };
  for (const [provider, metadata] of Object.entries(next)) {
    if (Object.hasOwn(held, provider)) merged[provider] = { ...held[provider], ...metadata };
  }
  return merged;
}

/**
 * Checks if an ID is a simple numeric string (e.g., "0", "1", "2").
 * Anthropic and Google providers use these indices which reset per LLM call,
 * while OpenAI uses UUIDs that are already unique.
 */
function isNumericId(id: string): boolean {
  return /^\d+$/.test(id);
}

export class AISDKV5InputStream extends MastraModelInput {
  #generateId: IdGenerator;
  #stripCitations: boolean;

  constructor({
    component,
    name,
    generateId,
    stripCitations = false,
  }: {
    component: RegisteredLogger;
    name: string;
    generateId?: IdGenerator;
    stripCitations?: boolean;
  }) {
    super({ component, name });
    this.#generateId = generateId ?? defaultGenerateId;
    this.#stripCitations = stripCitations;
  }

  async transform({
    runId,
    stream,
    controller,
  }: {
    runId: string;
    stream: ReadableStream<LanguageModelV2StreamPart>;
    controller: ReadableStreamDefaultController<ChunkType>;
  }) {
    // Map numeric IDs to unique IDs for uniqueness across steps.
    // Workaround for @ai-sdk/anthropic and @ai-sdk/google duplicate IDs bug:
    // These providers use numeric indices ("0", "1", etc.) that reset per LLM call.
    // See: https://github.com/mastra-ai/mastra/issues/9909
    const idMap = new Map<string, string>();

    const emit = (rawChunk: StreamPart) => {
      const transformedChunk = convertFullStreamChunkToMastra(rawChunk, {
        runId,
        stripCitations: this.#stripCitations,
      });

      if (transformedChunk) {
        // Replace numeric IDs with unique IDs for text chunks
        if (
          (transformedChunk.type === 'text-start' ||
            transformedChunk.type === 'text-delta' ||
            transformedChunk.type === 'text-end') &&
          transformedChunk.payload?.id &&
          isNumericId(transformedChunk.payload.id)
        ) {
          const originalId = transformedChunk.payload.id;
          if (!idMap.has(originalId)) {
            idMap.set(originalId, this.#generateId());
          }
          transformedChunk.payload.id = idMap.get(originalId)!;
        }

        safeEnqueue(controller, transformedChunk);
      }
    };

    const states: Record<DeltaKind, Map<string, CitationState>> = {
      'text-delta': new Map(),
      'reasoning-delta': new Map(),
      'tool-input-delta': new Map(),
    };
    const flush = (type: DeltaKind, id: string) => {
      const state = states[type].get(id);
      if (!state) return;
      states[type].delete(id);
      const delta = state.sanitizer.flush();
      if (delta || state.metadata) emit({ type, id, delta, providerMetadata: state.metadata });
    };
    const flushAll = () => {
      for (const type of ['text-delta', 'reasoning-delta', 'tool-input-delta'] as const) {
        for (const id of states[type].keys()) flush(type, id);
      }
    };

    for await (const chunk of stream) {
      const rawChunk = chunk as StreamPart;
      if (rawChunk.type === 'stream-start') {
        flushAll();
        idMap.clear();
      }
      if (this.#stripCitations) {
        switch (rawChunk.type) {
          case 'text-delta':
          case 'reasoning-delta':
          case 'tool-input-delta': {
            const { type, id, providerMetadata } = rawChunk;
            let state = states[type].get(id);
            if (!state) {
              state = { sanitizer: new CitationStreamSanitizer(type === 'tool-input-delta') };
              states[type].set(id, state);
            }
            const delta = state.sanitizer.push(rawChunk.delta);
            if (type !== 'tool-input-delta') {
              if (delta || providerMetadata) emit({ ...rawChunk, delta });
            } else if (delta) {
              emit({ ...rawChunk, delta, providerMetadata: mergeMetadata(state.metadata, providerMetadata) });
              state.metadata = undefined;
            } else if (rawChunk.delta) {
              state.metadata = mergeMetadata(state.metadata, providerMetadata);
            }
            continue;
          }
          case 'text-end':
            flush('text-delta', rawChunk.id);
            break;
          case 'reasoning-end':
            flush('reasoning-delta', rawChunk.id);
            break;
          case 'tool-input-end':
            flush('tool-input-delta', rawChunk.id);
            break;
          case 'tool-call':
            flush('tool-input-delta', rawChunk.toolCallId);
            break;
          case 'finish':
          case 'error':
            flushAll();
            break;
        }
      }
      emit(rawChunk);
    }
    flushAll();
  }
}
