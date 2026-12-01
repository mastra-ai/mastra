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

function getHeaderValue(headers: Record<string, string | undefined>, name: string): string | undefined {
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

/**
 * Returns the call-time headers with an `x-opencode-session` for `opencode-go`
 * derived from the request's own `x-thread-id` (Core memory sends that header per
 * call, not per model resolution). The header is only derived when no session is
 * already supplied by the call or the model config, and only when the call carries
 * a non-empty thread id; otherwise `callHeaders` is returned unchanged so the
 * model-resolution value or its cached UUID fallback still applies.
 *
 * A non-empty explicit session wins (any casing) and is preserved as-is. When
 * deriving, an empty-valued session entry is dropped first so a second casing
 * variant can never be added. Neither input object is mutated, and inputs for any
 * other provider are returned unchanged.
 */
export function applyOpencodeCallTimeSessionHeader(
  providerId: string,
  modelHeaders: Record<string, string | undefined> | undefined,
  callHeaders: Record<string, string | undefined> | undefined,
): Record<string, string | undefined> | undefined {
  if (providerId !== OPENCODE_GO_PROVIDER_ID) {
    return callHeaders;
  }

  const source = callHeaders ?? {};
  if (getHeaderValue(source, SESSION_HEADER) || getHeaderValue(modelHeaders ?? {}, SESSION_HEADER)) {
    return callHeaders;
  }

  const threadId = getHeaderValue(source, THREAD_ID_HEADER);
  if (!threadId) {
    return callHeaders;
  }

  const derived: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key.toLowerCase() === SESSION_HEADER) continue;
    derived[key] = value;
  }
  derived[SESSION_HEADER] = threadId;
  return derived;
}
