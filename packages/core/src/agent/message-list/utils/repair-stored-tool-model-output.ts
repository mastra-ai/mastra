/**
 * Read-side repair for a stored `providerMetadata.mastra.modelOutput` before it
 * replaces a tool-result `output` in the model prompt.
 *
 * Fresh writes already store a tagged tool-result output. Threads recorded
 * before that mapping (for example a PreToolUse block on core < 1.81.0) stored
 * an untagged `{ error: string }`. Copying that object into the prompt omits
 * the `output` providers require (#33027).
 *
 * Valid stored outputs are returned unchanged. A legacy error object becomes
 * `error-text`. Anything else returns undefined so the caller keeps the raw
 * tool result and the existing conversion applies.
 */
const TOOL_RESULT_OUTPUT_TYPES = new Set(['text', 'json', 'error-text', 'error-json', 'content', 'execution-denied']);

function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).every(isJsonValue);
  }
  return false;
}

// AI SDK v6 accepts a provider-keyed record for file ids.
function isFileId(value: unknown): boolean {
  if (typeof value === 'string') return true;
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value as Record<string, unknown>).every(id => typeof id === 'string')
  );
}

// AI SDK v7 (`LanguageModelV4`) file parts carry tagged `data`.
function isV4FileData(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  if (data.type === 'data') return typeof data.data === 'string' || data.data instanceof Uint8Array;
  if (data.type === 'url') return typeof data.url === 'string' || data.url instanceof URL;
  if (data.type === 'reference') return isFileId(data.reference) && typeof data.reference === 'object';
  if (data.type === 'text') return typeof data.text === 'string';
  return false;
}

function isContentPart(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const part = value as Record<string, unknown>;
  if (part.type === 'text') return typeof part.text === 'string';
  if (part.type === 'media') return typeof part.data === 'string' && typeof part.mediaType === 'string';
  if (part.type === 'file-data') return typeof part.data === 'string' && typeof part.mediaType === 'string';
  if (part.type === 'file-url') return typeof part.url === 'string';
  if (part.type === 'file-id') return isFileId(part.fileId);
  if (part.type === 'image-data') return typeof part.data === 'string' && typeof part.mediaType === 'string';
  if (part.type === 'image-url') return typeof part.url === 'string';
  if (part.type === 'image-file-id') return isFileId(part.fileId);
  if (part.type === 'file') return isV4FileData(part.data) && typeof part.mediaType === 'string';
  if (part.type === 'custom') return true;
  return false;
}

function isValidToolResultOutput(value: Record<string, unknown>): boolean {
  const type = value.type;
  if (typeof type !== 'string' || !TOOL_RESULT_OUTPUT_TYPES.has(type)) return false;

  if (type === 'execution-denied') {
    return value.reason === undefined || typeof value.reason === 'string';
  }

  if (type === 'text' || type === 'error-text') {
    return typeof value.value === 'string';
  }

  if (type === 'json' || type === 'error-json') {
    return 'value' in value && isJsonValue(value.value);
  }

  if (type === 'content') {
    return Array.isArray(value.value) && value.value.every(isContentPart);
  }

  return false;
}

export function repairStoredToolModelOutput(stored: unknown): unknown | undefined {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return undefined;

  const record = stored as Record<string, unknown>;
  if (isValidToolResultOutput(record)) return stored;

  // Pre-1.81 sandbox hook blocks persisted `{ error: string }` with no type tag.
  if (typeof record.error === 'string' && Object.keys(record).length === 1) {
    return { type: 'error-text', value: record.error };
  }

  return undefined;
}
