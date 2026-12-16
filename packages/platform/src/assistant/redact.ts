/** Most rows a read tool returns in one call; the result says when more exist. */
export const MAX_ROWS = 20;
/** Longest text a tool result carries per field. */
export const MAX_TEXT = 2000;
/** Deepest nesting a tool result keeps; anything below is replaced by a marker. */
const MAX_NESTING = 24;

const SECRET_KEY = /secret|token|password|credential|api.?key|authorization|connection.?(string|url|uri)|cookie/i;
/**
 * An auth scheme followed by its credential, as in an `Authorization` header copied into a message. The
 * scheme is matched as headers write it and the credential must look like one (8+ characters with a digit or
 * punctuation, or 16+ of any), so prose such as "Answer basic questions" is left alone.
 */
const AUTH_VALUE = /\b(Bearer|Basic)\s+(?:(?=[\w.~+/=-]*[\d_.~+/=-])[\w.~+/=-]{8,}|[\w.~+/=-]{16,})/g;
/** A query parameter whose name says it carries a credential. */
const SECRET_PARAM = /([?&;][^=&\s#]*(?:secret|token|password|passwd|api.?key|signature|sig|auth)[^=&\s#]*=)[^&\s#]+/gi;

/**
 * Masks secrets before a value reaches the model: structured secret-bearing fields, URL userinfo,
 * auth header values and credential query parameters inside text.
 */
export function redactForModel(value: unknown): unknown {
  return redact(value, 0);
}

function redact(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    return value
      .replace(/\/\/[^/@\s]+@/g, '//[redacted]@')
      .replace(AUTH_VALUE, '$1 [redacted]')
      .replace(SECRET_PARAM, '$1[redacted]')
      .slice(0, MAX_TEXT);
  }
  if (value && typeof value === 'object' && depth >= MAX_NESTING) return '[nested too deep]';
  if (Array.isArray(value)) return value.slice(0, MAX_ROWS).map(entry => redact(entry, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) && entry != null ? '[redacted]' : redact(entry, depth + 1);
    }
    return out;
  }
  return value;
}
