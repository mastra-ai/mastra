/** Most rows a read tool returns in one call; the result says when more exist. */
export const MAX_ROWS = 20;
/** Longest text a tool result carries per field. */
export const MAX_TEXT = 2000;
/** The marker a masked secret leaves; text carrying one can't be saved back as if it were the original. */
export const REDACTED = '[redacted]';
/** Deepest nesting a tool result keeps; anything below is replaced by a marker. */
const MAX_NESTING = 24;
/** Text scanned per string. The result keeps {@link MAX_TEXT}, so this bounds the pattern work. */
const MAX_SCAN = MAX_TEXT * 4;

const SECRET_KEY =
  /secret|token|password|passphrase|pwd|credential|(?:api|private|access|signing).?key|authorization|connection.?(string|url|uri)|cookie/i;
/** Model usage counts (`inputTokens`, `max_tokens`, `tokenCount`): evidence, not credentials. */
const TOKEN_COUNT =
  /(?:input|output|prompt|completion|total|max|cached|reasoning|cache.?(?:read|write))_?tokens?(?:_?count)?$|tokens?_?(?:count|used|limit)$/i;
const isSecretKey = (key: string) => SECRET_KEY.test(key) && !TOKEN_COUNT.test(key);
/** Auth schemes as headers write them; case-sensitive, so prose like "basic users" isn't one. */
const SCHEMES = 'Bearer|Basic|Token';
/** A word matched in any case inside a case-sensitive pattern. */
const anyCase = (word: string) => word.replace(/[a-z]/gi, letter => `[${letter.toUpperCase()}${letter.toLowerCase()}]`);
/** The schemes in any case, as clients that copy an OAuth `token_type` write them (`bearer`). */
const ANY_SCHEME = SCHEMES.split('|').map(anyCase).join('|');
/**
 * A value shaped like a credential: 8+ characters including a digit, one of `_ ~ + / =`, or a dot
 * inside it (as in a JWT). Prose such as "Basic read-only access" or "Basic troubleshooting." isn't.
 */
const CREDENTIAL = String.raw`(?=[\w.~+/=-]*(?:[\d_~+/=]|\.[\w-]))[\w.~+/=-]{8,}`;
/** An auth scheme followed by a credential, as in a header copied into a message. */
const AUTH_VALUE = new RegExp(String.raw`\b(${SCHEMES})\s+${CREDENTIAL}`, 'g');
/**
 * A credential header written out as text. After `=`, or a capitalized scheme, any value is masked;
 * after `:` with a lowercase scheme or none, only a credential-shaped one, so a heading like
 * "Authorization: only managers approve" or "Authorization: basic users can read" stays.
 */
const AUTH_HEADER = new RegExp(
  String.raw`\b((?:${anyCase('proxy-')})?${anyCase('authorization')}|${anyCase('x-api-key')})(?:` +
    [
      String.raw`(\s*[:=]\s*(?:${SCHEMES})\s+)[^\s,;"']+`,
      String.raw`(\s*=\s*(?:${ANY_SCHEME})\s+)[^\s,;"'&]+`,
      String.raw`(\s*=\s*)[^\s,;"'&]+`,
      String.raw`(\s*:\s*(?:(?:${ANY_SCHEME})\s+)?)${CREDENTIAL}`,
    ].join('|') +
    ')',
  'g',
);
/**
 * A cookie header carries a bag of credentials, so its value is masked to the end of the line or to
 * the quote or brace that closes it when the header sits inside a logged object.
 */
const COOKIE_HEADER = /\b((?:set-)?cookie\s*:\s*['"]?)[^\r\n'"}]+/gi;
/**
 * A query parameter whose name ends in a credential word (`access_token`, `X-Amz-Signature`, `sig`,
 * `key`, `api_key`), so `author`, `design` or `sortKey` aren't.
 */
const SECRET_PARAM =
  /([?&;][^=&\s#]{0,40}?(?:secret|token|password|passwd|api.?key|(?<![a-z])key|signature|sig|auth)(?![a-z])[^=&\s#]{0,20}=)[^&\s#]+/gi;
/**
 * The start of a JSON member and its value, at any escaping depth (`"k":`, `\"k\":`). Real escaping
 * depths are 0, 1, 3, 7 and 15 backslashes; the bound keeps a long backslash run from backtracking.
 */
const MEMBER_START = /(\\{0,15})"([^"\\]{1,64})\1"\s*:\s*/g;
/** The start of a JSON value other than a string or null. */
const JSON_VALUE = /^(?:[-\d{[]|true\b|false\b)/;
/** An auth scheme at the start of a loose value, in any case. */
const LEADING_SCHEME = new RegExp(String.raw`(?:${ANY_SCHEME})\s+`, 'y');
/** A JSON null, which says nothing and stays. */
const NULL = /^null\b/;
/** Where a number, boolean or loose value ends. */
const LITERAL_END = /[,}\]\s\\]/g;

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
      out[key] = isSecretKey(key) && entry != null ? REDACTED : redact(entry, depth + 1);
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
      (_, name: string, ...separators: (string | undefined)[]) =>
        `${name}${separators.slice(0, 4).find(separator => separator !== undefined)}${REDACTED}`,
    )
    .replace(AUTH_VALUE, `$1 ${REDACTED}`)
    .replace(SECRET_PARAM, `$1${REDACTED}`)
    .slice(0, MAX_TEXT);
}

/**
 * Masks the values of secret-named JSON members in serialized text, except null. A string runs to its
 * closing quote at the member's escaping depth, or to the end of the text when a preview cut it short.
 */
function maskJsonMembers(text: string): string {
  let out = '';
  let from = 0;
  for (const match of text.matchAll(MEMBER_START)) {
    if (match.index < from) continue;
    const depth = match[1]?.length ?? 0;
    if (!isSecretKey(match[2] ?? '')) continue;
    const at = match.index + match[0].length;
    const quote = `${'\\'.repeat(depth)}"`;
    if (text.startsWith(quote, at)) {
      out += text.slice(from, at + quote.length) + REDACTED;
      from = closingQuote(text, at + quote.length, depth);
    } else if (JSON_VALUE.test(text.slice(at, at + 6))) {
      // A number, boolean, object or array under a secret name is masked whole, as structured values are.
      out += text.slice(from, at) + REDACTED;
      from = valueEnd(text, at, depth);
    } else if (!NULL.test(text.slice(at, at + 5))) {
      // Not JSON: a loose log or template (`"apiKey": sk-…`, `"Authorization": bearer …`). The value
      // runs to the next separator; a leading scheme stays readable.
      LEADING_SCHEME.lastIndex = at;
      const scheme = LEADING_SCHEME.exec(text)?.[0] ?? '';
      out += text.slice(from, at + scheme.length) + REDACTED;
      LITERAL_END.lastIndex = at + scheme.length;
      from = LITERAL_END.exec(text)?.index ?? text.length;
    }
  }
  return out + text.slice(from);
}

/** Whether the quote at `index` opens or closes a string at `depth` escapes, and where its escapes start. */
function quoteAt(text: string, index: number, from: number, depth: number): number | undefined {
  let run = 0;
  while (index - run - 1 >= from && text[index - run - 1] === '\\') run++;
  return (depth === 0 ? run % 2 === 0 : run === depth) ? index - run : undefined;
}

/** Where a string value opened at `depth` escapes closes: a quote behind exactly that many backslashes. */
function closingQuote(text: string, at: number, depth: number): number {
  for (let index = text.indexOf('"', at); index !== -1; index = text.indexOf('"', index + 1)) {
    const start = quoteAt(text, index, at, depth);
    if (start !== undefined) return start;
  }
  return text.length;
}

/**
 * Where a non-string value ends: an object or array at its matching bracket, skipping brackets inside
 * its strings; anything else at the next separator. A value cut short runs to the end of the text.
 */
function valueEnd(text: string, at: number, depth: number): number {
  const open = text[at];
  if (open !== '{' && open !== '[') {
    LITERAL_END.lastIndex = at;
    return LITERAL_END.exec(text)?.index ?? text.length;
  }
  let nesting = 0;
  let inString = false;
  for (let index = at; index < text.length; index++) {
    const char = text[index];
    if (char === '"' && quoteAt(text, index, at, depth) !== undefined) inString = !inString;
    else if (inString) continue;
    else if (char === '{' || char === '[') nesting++;
    else if ((char === '}' || char === ']') && --nesting === 0) return index + 1;
  }
  return text.length;
}
