const MARK = '[REDACTED]';

function redactString(value: string, token: string): string {
  // A JSON body can carry the token escaped (`\/`, `\uXXXX`), so cover the encoded forms too.
  const forms = new Set([
    token,
    JSON.stringify(token).slice(1, -1),
    JSON.stringify(token).slice(1, -1).replaceAll('/', '\\/'),
    [...token].map(c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''),
  ]);
  let out = value;
  for (const form of forms) if (form) out = out.replaceAll(form, MARK);
  return out;
}

function redactValue(value: unknown, token: string): unknown {
  if (typeof value === 'string') return redactString(value, token);
  if (Array.isArray(value)) return value.map(item => redactValue(item, token));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item, token)]));
  return value;
}

/** Removes a credential from an error body, including JSON-escaped forms and values that decode to it. */
export function redactCredential(text: string, token: unknown): string {
  if (typeof token !== 'string' || !token) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return redactString(JSON.stringify(redactValue(parsed, token)), token);
  } catch {
    // Not JSON; redact the literal and escaped forms below.
  }
  return redactString(text, token);
}

function mentions(error: unknown, token: string, seen = new Set<unknown>()): boolean {
  if (error === undefined || error === null || seen.has(error)) return false;
  seen.add(error);
  if (typeof error !== 'object') return redactString(String(error), token) !== String(error);
  const { message, name, cause } = error as { message?: unknown; name?: unknown; cause?: unknown };
  return (
    [message, name, (error as { stack?: unknown }).stack].some(
      value => typeof value === 'string' && redactString(value, token) !== value,
    ) || mentions(cause, token, seen)
  );
}

/**
 * Rethrows a transport failure unchanged unless it carries the credential; then rethrows a same-kind
 * error with the credential removed and without the original stack or cause.
 */
export function redactTransportError(error: unknown, token: unknown): never {
  if (typeof token !== 'string' || !token || !mentions(error, token)) throw error;
  const source = error instanceof Error ? error : new Error(String(error));
  const message = redactCredential(source.message, token);
  const safe = source instanceof TypeError ? new TypeError(message) : new Error(message);
  safe.name = redactCredential(source.name, token);
  throw safe;
}
