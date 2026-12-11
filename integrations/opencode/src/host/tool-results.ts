import type { MastraPart } from '../server/contracts.js';

// Decoding of the part shapes OpenCode puts into hook messages, at @opencode/plugin 2.5.1. Hook
// messages are typed, but a plugin running before this one can put anything in the list, so every
// read goes through loose shapes and nothing assumes a field exists.

type Loose = Record<string, unknown>;

/** A folded tool result; `errorText` is set when the tool failed. */
export interface ToolOutcome {
  result: unknown;
  errorText?: string;
}

/**
 * What a tool returned, from an OpenCode `ToolResultValue`: `text`, `json`, `content` (a list of
 * `Tool.Content`) or `error` (packages/ai/src/schema/tools.ts).
 */
export function toolOutcome(part: Loose): ToolOutcome {
  const value = isObject(part.result) ? part.result : undefined;
  switch (value?.type) {
    case 'text':
    case 'json':
      return { result: value.value };
    case 'content':
      return { result: contentResult(value.value) };
    case 'error': {
      const failure = value.value;
      const result =
        isObject(failure) && 'content' in failure ? { ...failure, content: contentResult(failure.content) } : failure;
      return { result, errorText: errorText(failure) };
    }
    default:
      return { result: part.result };
  }
}

/**
 * The message of an error result. A failed local tool is stored as
 * `{ error: { type, message }, content }` (packages/core/src/session/runner/to-llm-message.ts,
 * `toolResult`; `SessionError.Error` in packages/schema/src/session-error.ts).
 */
export function errorText(value: unknown): string {
  if (typeof value === 'string') return value;
  const error = isObject(value) && isObject(value.error) ? value.error : undefined;
  return typeof error?.message === 'string' ? error.message : safeJson(value);
}

/**
 * A tool's `Tool.Content` list, items `{ type: 'text', text }` or `{ type: 'file', uri, mime }`
 * (packages/schema/src/tool.ts). Text-only content becomes one string, which is how the Observer
 * reads most results. Inline `data:` URIs are cut down to their media type: the token counter
 * would count the base64 payload as text and trigger observation on a single screenshot.
 */
export function contentResult(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const items = value.filter(isObject);
  if (items.length > 0 && items.every((item) => item.type === 'text' && typeof item.text === 'string')) {
    return items.map((item) => item.text as string).join('\n');
  }
  return items.map((item) =>
    item.type === 'file' && typeof item.uri === 'string' && item.uri.startsWith('data:')
      ? { ...item, uri: `${item.uri.slice(0, item.uri.indexOf(',') + 1)}[omitted]` }
      : item,
  );
}

/**
 * Maps an OpenCode media part to a Mastra `file` part. The part holds a `Media.Asset` whose
 * `source` is `bytes`, `base64`, `url` or `ref` (packages/ai/src/media.ts). A `ref` source is a
 * provider-side handle with no bytes or URL Mastra could read, so it maps to nothing.
 */
export function mediaFile(part: Loose): MastraPart | undefined {
  const media = isObject(part.media) ? part.media : undefined;
  const source = isObject(media?.source) ? media.source : undefined;
  if (source === undefined) return undefined;
  const declared = typeof media?.mediaType === 'string' ? media.mediaType : source.mediaType;
  const mimeType = typeof declared === 'string' && declared !== '' ? declared : 'application/octet-stream';
  let data: string | undefined;
  if (source.type === 'base64' && typeof source.data === 'string') data = source.data;
  else if (source.type === 'url' && typeof source.url === 'string') data = source.url;
  else if (source.type === 'bytes' && source.data instanceof Uint8Array) data = Buffer.from(source.data).toString('base64');
  return data === undefined ? undefined : { type: 'file', mimeType, data };
}

/** JSON text of a value that may not be serialisable. */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Whether `value` is a non-null object. */
function isObject(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null;
}
