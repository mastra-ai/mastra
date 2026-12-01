import { randomUUID } from 'node:crypto';

/**
 * OpenCode Go rejects inference requests that don't carry an `x-opencode-session`
 * header with a 400 `MissingSessionID` error, so Mastra fills it in automatically.
 *
 * The header is only applied to the exact `opencode-go` provider id. Plain
 * `opencode`, similarly prefixed custom providers and unrelated providers are left
 * untouched, as is the caller's User-Agent.
 */
const OPENCODE_GO_PROVIDER_ID = 'opencode-go';
const SESSION_HEADER = 'x-opencode-session';
const THREAD_ID_HEADER = 'x-thread-id';

function getHeaderValue(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

/**
 * Returns `headers` with an `x-opencode-session` value for `opencode-go`:
 * an explicitly supplied session header is preserved (any casing) without adding a
 * second casing variant; otherwise the model-resolution `x-thread-id` is reused;
 * otherwise a fresh UUID is generated.
 *
 * Inputs for any other provider are returned unchanged and the caller's object is
 * never mutated.
 */
export function applyOpencodeSessionHeader(providerId: string, headers: Record<string, string>): Record<string, string>;
export function applyOpencodeSessionHeader(
  providerId: string,
  headers?: Record<string, string>,
): Record<string, string> | undefined;
export function applyOpencodeSessionHeader(
  providerId: string,
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  if (providerId !== OPENCODE_GO_PROVIDER_ID) {
    return headers;
  }

  const resolved = headers ?? {};
  if (getHeaderValue(resolved, SESSION_HEADER) !== undefined) {
    return resolved;
  }

  const threadId = getHeaderValue(resolved, THREAD_ID_HEADER);
  return { ...resolved, [SESSION_HEADER]: threadId || randomUUID() };
}
