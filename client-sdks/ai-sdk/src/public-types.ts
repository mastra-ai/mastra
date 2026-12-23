import type { InferUIMessageChunk as InferUIMessageChunkV5, UIMessage as UIMessageV5 } from '@internal/ai-sdk-v5';
import type { InferUIMessageChunk as InferUIMessageChunkV6, UIMessage as UIMessageV6 } from '@internal/ai-v6';
import type { UIMessageChunk as UIMessageChunkV7, UIMessage as UIMessageV7 } from '@internal/ai-v7';

/**
 * Adds the run's `traceId` to the options an AI SDK `messageMetadata` callback receives, so the callback can put it
 * in message metadata (e.g. `({ part, traceId }) => (part.type === 'start' ? { traceId } : undefined)`).
 * `traceId` is undefined when tracing is disabled.
 */
export type WithTraceId<T> = T extends (options: infer O) => infer R ? (options: O & { traceId?: string }) => R : T;

export type V5UIMessage = UIMessageV5;
export type V6UIMessage = UIMessageV6;
export type V7UIMessage = UIMessageV7;
export type V7UIMessageInput = Omit<V7UIMessage, 'parts'> & { parts: Array<{ type: string }> };

type V7KnownPart = V7UIMessage['parts'][number];
type InvalidV7Part<Part extends { type: string }> = Part extends V7KnownPart
  ? never
  : Part['type'] extends V7KnownPart['type']
    ? Part
    : Extract<V7KnownPart['type'], Part['type']>;

// Check inferred parts without letting an unknown discriminator mask a malformed known part.
export type V7CheckedMessages<Message extends V7UIMessageInput> = [
  InvalidV7Part<NoInfer<Message>['parts'][number]>,
] extends [never]
  ? unknown
  : V7UIMessage[];

type V7DataPart = { type: `data-${string}`; data: unknown };
type V7DataOf<Part> = {
  [DataPart in Extract<Part, V7DataPart> as DataPart['type'] extends `data-${infer Name}`
    ? Name
    : never]: DataPart['data'];
};

// Newer input parts must not expand the chunks emitted by the pinned v7 stream.
export type V7StreamMessage<Message extends V7UIMessageInput> = Message extends V7UIMessage
  ? Message
  : UIMessageV7<Message extends { metadata?: infer Metadata } ? Metadata : unknown, V7DataOf<Message['parts'][number]>>;

export type SupportedUIMessage = V5UIMessage | V6UIMessage | V7UIMessage;
export type SupportedUIMessageStream = V5UIMessageStream | V6UIMessageStream | V7UIMessageStream;
export type V5UIMessageStream<UI_MESSAGE extends V5UIMessage = V5UIMessage> = ReadableStream<
  InferUIMessageChunkV5<UI_MESSAGE>
>;
export type V6UIMessageStream<UI_MESSAGE extends V6UIMessage = V6UIMessage> = ReadableStream<
  InferUIMessageChunkV6<UI_MESSAGE>
>;
// Derive v7 chunks structurally. `InferUIMessageChunk` infers data types through the pinned `UIMessage` alias, which
// silently falls back to `data-${string}` for an equivalent UIMessage declared by the consumer's own `ai` copy.
type V7MetadataOf<UI_MESSAGE> = UI_MESSAGE extends { metadata?: infer Metadata } ? Metadata : unknown;
export type V7UIMessageStream<UI_MESSAGE extends V7UIMessage = V7UIMessage> = ReadableStream<
  UIMessageChunkV7<V7MetadataOf<UI_MESSAGE>, V7DataOf<UI_MESSAGE['parts'][number]>>
>;
