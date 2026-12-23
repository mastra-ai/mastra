import { randomUUID } from 'node:crypto';

/**
 * OpenCode Go rejects inference requests that don't carry an `x-opencode-session`
 * header with a 400 `MissingSessionID` error, so Mastra fills it in automatically.
 *
 * Only a non-empty session value counts as an explicit session: an empty value is
 * unusable for the provider, so it is dropped rather than sent, and it never
 * suppresses the thread/UUID fallback or shadows a valid session added elsewhere.
 * The header is only applied to the exact `opencode-go` provider id. Plain
 * `opencode`, similarly prefixed custom providers and unrelated providers are left
 * untouched, as is the caller's User-Agent.
 */
const OPENCODE_GO_PROVIDER_ID = 'opencode-go';
const SESSION_HEADER = 'x-opencode-session';
const THREAD_ID_HEADER = 'x-thread-id';

/** First non-empty value for `name`, matched case-insensitively. */
function getNonEmptyHeaderValue(headers: Record<string, string | undefined>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && value) return value;
  }
  return undefined;
}

/**
 * Drops session entries whose value is empty, returning the input itself when there
 * is nothing to drop. An empty session value can never be used by OpenCode Go, and
 * leaving one in place would shadow a valid session that is merged in later.
 */
function dropEmptySessionValues(headers: Record<string, string | undefined>): Record<string, string | undefined> {
  const emptyKeys = Object.keys(headers).filter(key => key.toLowerCase() === SESSION_HEADER && !headers[key]);
  if (emptyKeys.length === 0) return headers;

  const next = { ...headers };
  for (const key of emptyKeys) delete next[key];
  return next;
}

/**
 * Returns `headers` with an `x-opencode-session` value for `opencode-go`: a non-empty
 * session header is preserved as-is (any casing) while empty session entries are
 * dropped, otherwise the model-resolution `x-thread-id` is reused, otherwise a fresh
 * UUID is generated.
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

  if (getNonEmptyHeaderValue(resolved, SESSION_HEADER) !== undefined) {
    const hasEmptySession = Object.keys(resolved).some(key => key.toLowerCase() === SESSION_HEADER && !resolved[key]);
    if (!hasEmptySession) return resolved;

    const cleaned: Record<string, string> = {};
    for (const [key, value] of Object.entries(resolved)) {
      if (key.toLowerCase() === SESSION_HEADER && !value) continue;
      cleaned[key] = value;
    }
    return cleaned;
  }

  const threadId = getNonEmptyHeaderValue(resolved, THREAD_ID_HEADER);
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(resolved)) {
    // Every session entry left here is empty, so the derived value replaces them all.
    if (key.toLowerCase() === SESSION_HEADER) continue;
    next[key] = value;
  }
  next[SESSION_HEADER] = threadId || randomUUID();
  return next;
}

/**
 * Returns the call-time headers with an `x-opencode-session` for `opencode-go`
 * derived from the request's own `x-thread-id` (Core memory sends that header per
 * call, not per model resolution).
 *
 * A non-empty session in the call headers wins as-is. Empty session values are
 * dropped first: they are unusable, and one would otherwise shadow the session
 * already resolved from the model config. After that, a non-empty model-config
 * session is left to apply through the provider merge, a non-empty call-time thread
 * id supplies the session, and otherwise the headers are returned with only the
 * unusable empty session values removed.
 *
 * Neither input object is mutated, and inputs for any other provider are returned
 * unchanged.
 */
export function applyOpencodeCallTimeSessionHeader(
  providerId: string,
  modelHeaders: Record<string, string | undefined> | undefined,
  callHeaders: Record<string, string | undefined> | undefined,
): Record<string, string | undefined> | undefined {
  if (providerId !== OPENCODE_GO_PROVIDER_ID) {
    return callHeaders;
  }
  if (!callHeaders) {
    return callHeaders;
  }

  const explicitCallSession = getNonEmptyHeaderValue(callHeaders, SESSION_HEADER);
  if (explicitCallSession !== undefined) {
    return dropEmptySessionValues(callHeaders);
  }

  const base = dropEmptySessionValues(callHeaders);

  if (getNonEmptyHeaderValue(modelHeaders ?? {}, SESSION_HEADER) !== undefined) {
    return base;
  }

  const threadId = getNonEmptyHeaderValue(callHeaders, THREAD_ID_HEADER);
  if (!threadId) {
    return base;
  }

  return { ...base, [SESSION_HEADER]: threadId };
}
