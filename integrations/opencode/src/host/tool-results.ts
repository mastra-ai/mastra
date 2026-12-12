import type { MastraPart } from '../server/contracts.js';

// Hook part shapes at @opencode/plugin 2.5.1. Another plugin can put anything in the list.

type Loose = Record<string, unknown>;

export interface ToolOutcome {
  result: unknown;
  /** Set when the tool failed. */
  errorText?: string;
}

// `ToolResultValue` is `text`, `json`, `content` or `error` (ai/src/schema/tools.ts).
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

// A failed local tool is `{ error: { type, message }, content }` (core/src/session/runner/to-llm-message.ts).
export function errorText(value: unknown): string {
  if (typeof value === 'string') return value;
  const error = isObject(value) && isObject(value.error) ? value.error : undefined;
  return typeof error?.message === 'string' ? error.message : safeJson(value);
}

// `Tool.Content` items are text or `{ type: 'file', uri, mime }` (schema/src/tool.ts). Inline `data:`
// URIs are cut because the token counter would count the base64 as text.
function contentResult(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const items = value.filter(isObject);
  if (items.length > 0 && items.every(item => item.type === 'text' && typeof item.text === 'string')) {
    return items.map(item => item.text as string).join('\n');
  }
  return items.map(item =>
    item.type === 'file' && typeof item.uri === 'string' && item.uri.startsWith('data:')
      ? { ...item, uri: `${item.uri.slice(0, item.uri.indexOf(',') + 1)}[omitted]` }
      : item,
  );
}

// Asset sources are `bytes`, `base64`, `url` or `ref` (ai/src/media.ts); a `ref` is a provider handle Mastra cannot read.
export function mediaFile(part: Loose): MastraPart | undefined {
  const media = isObject(part.media) ? part.media : undefined;
  const source = isObject(media?.source) ? media.source : undefined;
  if (source === undefined) return undefined;
  const declared = typeof media?.mediaType === 'string' ? media.mediaType : source.mediaType;
  const mimeType = typeof declared === 'string' && declared !== '' ? declared : 'application/octet-stream';
  let data: string | undefined;
  if (source.type === 'base64' && typeof source.data === 'string') data = source.data;
  else if (source.type === 'url' && typeof source.url === 'string') data = source.url;
  else if (source.type === 'bytes' && source.data instanceof Uint8Array)
    data = Buffer.from(source.data).toString('base64');
  return data === undefined ? undefined : { type: 'file', mimeType, data };
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function isObject(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null;
}
