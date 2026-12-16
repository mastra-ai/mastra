/** Most rows a read tool returns in one call; the result says when more exist. */
export const MAX_ROWS = 20;
/** Longest text a tool result carries per field. */
export const MAX_TEXT = 2000;
/** The marker a masked secret leaves; text carrying one can't be saved back as if it were the original. */
export const REDACTED = '[redacted]';
/** Deepest nesting a tool result keeps; anything below is replaced by a marker. */
const MAX_NESTING = 24;
/** Text scanned per string. The result keeps {@link MAX_TEXT}, so this only bounds the pattern work. */
const MAX_SCAN = MAX_TEXT * 4;

const SECRET_KEY = /secret|token|password|credential|api.?key|authorization|connection.?(string|url|uri)|cookie/i;
/** Auth schemes as headers write them. */
const SCHEMES = 'Bearer|Basic|Token';
/**
 * A value shaped like a credential: 8+ characters including a digit, one of `_ ~ + / =`, or a dot
 * inside it (as in a JWT). Prose such as "Basic read-only access" or "Basic troubleshooting." isn't.
 */
const CREDENTIAL = String.raw`(?=[\w.~+/=-]*(?:[\d_~+/=]|\.[\w-]))[\w.~+/=-]{8,}`;
/** An auth scheme followed by a credential, as in a header copied into a message. */
const AUTH_VALUE = new RegExp(String.raw`\b(${SCHEMES})\s+${CREDENTIAL}`, 'g');
/**
 * A credential header written out as text. After a scheme or `=`, any value is masked; after `:`
 * alone, only a credential-shaped one, so a heading like "Authorization: only managers approve" stays.
 */
const AUTH_HEADER = new RegExp(
  String.raw`\b((?:proxy-)?authorization|x-api-key)(?:(\s*[:=]\s*(?:${SCHEMES})\s+)[^\s,;"']+|(\s*=\s*)[^\s,;"'&]+|(\s*:\s*)${CREDENTIAL})`,
  'gi',
);
/** A cookie header carries a bag of credentials, so everything after it on the line is masked. */
const COOKIE_HEADER = /\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi;
/**
 * A query parameter whose name ends in a credential word (`access_token`, `X-Amz-Signature`, `sig`),
 * so `author` or `design` aren't.
 */
const SECRET_PARAM =
  /([?&;][^=&\s#]{0,40}?(?:secret|token|password|passwd|api.?key|signature|sig|auth)(?![a-z])[^=&\s#]{0,20}=)[^&\s#]+/gi;
/** The start of a JSON member and its string value, at any escaping depth (`"k":"`, `\"k\":\"`). */
const MEMBER_START = /(\\*)"([^"\\]{1,64})\1"\s*:\s*\1"/g;

/**
 * Masks secrets before a value reaches the model: structured secret-bearing fields, and inside text
 * URL userinfo, secret-named JSON members (also cut short or escaped inside another string),
 * credential and cookie headers, auth scheme values and credential query parameters.
 */
export function redactForModel(value: unknown): unknown {
  return redact(value, 0);
}

function redact(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactText(value);
  if (value && typeof value === 'object' && depth >= MAX_NESTING) return '[nested too deep]';
  if (Array.isArray(value)) return value.slice(0, MAX_ROWS).map(entry => redact(entry, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) && entry != null ? REDACTED : redact(entry, depth + 1);
    }
    return out;
  }
  return value;
}

function redactText(text: string): string {
  return maskJsonMembers(text.slice(0, MAX_SCAN))
    .replace(/\/\/[^/@\s]+@/g, `//${REDACTED}@`)
    .replace(COOKIE_HEADER, `$1${REDACTED}`)
    .replace(
      AUTH_HEADER,
      (_, name: string, schemed?: string, equals?: string, colon?: string) =>
        `${name}${schemed ?? equals ?? colon}${REDACTED}`,
    )
    .replace(AUTH_VALUE, `$1 ${REDACTED}`)
    .replace(SECRET_PARAM, `$1${REDACTED}`)
    .slice(0, MAX_TEXT);
}

/**
 * Masks the string values of secret-named JSON members in serialized text. A value runs to its
 * closing quote at the member's escaping depth, or to the end of the text when a preview cut it short.
 */
function maskJsonMembers(text: string): string {
  let out = '';
  let from = 0;
  for (const match of text.matchAll(MEMBER_START)) {
    if (match.index < from) continue;
    const [start, escapes, key] = match as unknown as [string, string, string];
    if (!SECRET_KEY.test(key)) continue;
    const valueStart = match.index + start.length;
    out += text.slice(from, valueStart) + REDACTED;
    from = closingQuote(text, valueStart, escapes.length);
  }
  return out + text.slice(from);
}

/** Where a string value opened at `depth` escapes closes: a quote behind exactly that many backslashes. */
function closingQuote(text: string, at: number, depth: number): number {
  for (let index = text.indexOf('"', at); index !== -1; index = text.indexOf('"', index + 1)) {
    let run = 0;
    while (index - run - 1 >= at && text[index - run - 1] === '\\') run++;
    if (depth === 0 ? run % 2 === 0 : run === depth) return index - run;
  }
  return text.length;
}
