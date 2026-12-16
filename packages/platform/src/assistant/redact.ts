/** Most rows a read tool returns in one call; the result says when more exist. */
export const MAX_ROWS = 20;
/** Longest text a tool result carries per field. */
export const MAX_TEXT = 2000;
/** Deepest nesting a tool result keeps; anything below is replaced by a marker. */
const MAX_NESTING = 24;

const SECRET_KEY = /secret|token|password|credential|api.?key|authorization|connection.?(string|url|uri)|cookie/i;
/**
 * An auth scheme followed by its credential, as in a header copied into a message. The scheme is matched
 * as headers write it and the credential must look like one (8+ characters including a digit or one of
 * `. _ ~ + / =`), so prose such as "Basic read-only access" or "Bearer token-based auth" is left alone.
 */
const AUTH_VALUE = /\b(Bearer|Basic)\s+(?=[\w.~+/=-]*[\d_.~+/=])[\w.~+/=-]{8,}/g;
/** A credential-carrying header written out as text, whatever its value looks like. */
const AUTH_HEADER =
  /\b((?:proxy-)?authorization|(?:set-)?cookie|x-api-key)(\s*[:=]\s*)(?:(Bearer|Basic|Token)\s+)?[^\s,;"']+/gi;
/** A JSON string member, as in an error or payload preview that was serialized before it reached us. */
const JSON_MEMBER = /"((?:[^"\\]|\\.)*)"(\s*:\s*)"(?:[^"\\]|\\.)*"/g;
/** A query parameter whose name says it carries a credential. */
const SECRET_PARAM = /([?&;][^=&\s#]*(?:secret|token|password|passwd|api.?key|signature|sig|auth)[^=&\s#]*=)[^&\s#]+/gi;

/**
 * Masks secrets before a value reaches the model: structured secret-bearing fields, and inside text
 * URL userinfo, secret-named JSON members, credential headers, auth scheme values and credential
 * query parameters.
 */
export function redactForModel(value: unknown): unknown {
  return redact(value, 0);
}

function redact(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    return value
      .replace(/\/\/[^/@\s]+@/g, '//[redacted]@')
      .replace(JSON_MEMBER, (member, key: string, colon: string) =>
        SECRET_KEY.test(key) ? `"${key}"${colon}"[redacted]"` : member,
      )
      .replace(
        AUTH_HEADER,
        (_, name: string, sep: string, scheme?: string) => `${name}${sep}${scheme ? `${scheme} ` : ''}[redacted]`,
      )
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
