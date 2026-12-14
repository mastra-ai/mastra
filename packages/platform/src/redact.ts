const MARK = '[REDACTED]';
// Any JSON string literal, so escaped or mixed-escaped credentials (`abc\/def-\u0031`) are found once decoded.
const JSON_STRING = /"(?:[^"\\]|\\.)*"/g;

function redactString(value: string, token: string): string {
  const literals = value.replace(JSON_STRING, literal => {
    try {
      const decoded = JSON.parse(literal) as string;
      return decoded.includes(token) ? JSON.stringify(decoded.replaceAll(token, MARK)) : literal;
    } catch {
      return literal;
    }
  });
  // Escaped forms outside a complete string literal (e.g. truncated bodies).
  const forms = new Set([
    token,
    JSON.stringify(token).slice(1, -1),
    JSON.stringify(token).slice(1, -1).replaceAll('/', '\\/'),
    [...token].map(c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''),
  ]);
  let out = literals;
  for (const form of forms) if (form) out = out.replaceAll(form, MARK);
  return out;
}

/** Removes a credential from text, including JSON-escaped and mixed-escaped forms. */
export function redactCredential(text: string, token: unknown): string {
  return typeof token === 'string' && token ? redactString(text, token) : text;
}

function mentions(error: unknown, token: string, seen = new Set<unknown>()): boolean {
  if (error === undefined || error === null || seen.has(error)) return false;
  seen.add(error);
  if (typeof error !== 'object') return redactString(String(error), token) !== String(error);
  const { message, name, stack, cause } = error as {
    message?: unknown;
    name?: unknown;
    stack?: unknown;
    cause?: unknown;
  };
  return (
    [message, name, stack].some(value => typeof value === 'string' && redactString(value, token) !== value) ||
    mentions(cause, token, seen)
  );
}

/**
 * Rethrows an error unchanged unless it carries the credential; then rethrows a same-kind error with
 * the credential removed and without the original stack or cause.
 */
export function redactError(error: unknown, token: unknown): never {
  if (typeof token !== 'string' || !token || !mentions(error, token)) throw error;
  const source = error instanceof Error ? error : new Error(String(error));
  const message = redactCredential(source.message, token);
  const Kind = source instanceof TypeError ? TypeError : source instanceof SyntaxError ? SyntaxError : Error;
  const safe = new Kind(message);
  safe.name = redactCredential(source.name, token);
  throw safe;
}
