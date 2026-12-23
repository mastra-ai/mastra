import { estimateTokenCount } from 'tokenx';

import { safeSlice } from './string-utils';

const ENCRYPTED_CONTENT_KEY = 'encryptedContent';
const ENCRYPTED_CONTENT_REDACTION_THRESHOLD = 256;

export const DEFAULT_OBSERVER_TOOL_RESULT_MAX_TOKENS = 5_000;

/** The string a boxed `String` serializes to; JSON.stringify unboxes it only after the replacer has run. */
function unboxedString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    String.prototype.valueOf.call(value);
  } catch {
    return undefined;
  }
  return String(value);
}

/** Redacts long `encryptedContent` strings: opaque provider data that would otherwise dominate the count. */
function redactEncryptedContent(key: string, value: unknown): unknown {
  if (key !== ENCRYPTED_CONTENT_KEY) return value;
  const text = unboxedString(value);
  return text !== undefined && text.length > ENCRYPTED_CONTENT_REDACTION_THRESHOLD
    ? `[stripped encryptedContent: ${text.length} characters]`
    : value;
}

/**
 * Serializes a tool result without truncating it.
 *
 * Token accounting must see the full result: the truncation applied by
 * {@link formatToolResultForObserver} exists to bound what the Observer LLM reads,
 * not to describe what the agent's provider context actually holds.
 */
export function serializeToolResultForTokenCounting(value: unknown): string {
  return stringifyToolResult(value);
}

/**
 * Returns a tool invocation's `errorText` as a string. The field is typed as a string, but
 * persisted or imported history can hold a structured error object, so anything that is not
 * a string is serialized. Nullish values become an empty string.
 */
export function toolErrorTextToString(errorText: unknown): string {
  return errorText == null ? '' : stringifyToolResult(errorText);
}

/**
 * Serializes with `JSON.stringify` itself, the serializer storage uses, so a count of this text describes what
 * storage holds and a reload reads back (`toJSON()`, boxed primitives, class instances, array indices).
 */
function stringifyToolResult(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }

  let json: string | undefined;
  try {
    json = JSON.stringify(value, redactEncryptedContent, 2);
  } catch {
    // Cycles and BigInt: storage cannot write these either.
    return String(value);
  }
  if (json === undefined) return '';
  // A value that serializes to a string (a boxed string, a toJSON() returning one) reloads as that raw string.
  return json.startsWith('"') ? (JSON.parse(json) as string) : json;
}

export function resolveToolResultValue(
  part: { providerMetadata?: Record<string, any> } | undefined,
  invocationResult: unknown,
): {
  value: unknown;
  usingStoredModelOutput: boolean;
} {
  const mastraMetadata = part?.providerMetadata?.mastra;
  // A nullish `modelOutput` means no mapping applied (e.g. completed background
  // tasks clear the dispatch placeholder with `null`); fall back to the raw result.
  const modelOutput = mastraMetadata && typeof mastraMetadata === 'object' ? mastraMetadata.modelOutput : undefined;
  if (modelOutput != null) {
    return {
      value: modelOutput,
      usingStoredModelOutput: true,
    };
  }

  return {
    value: invocationResult,
    usingStoredModelOutput: false,
  };
}

// Keep exact counts for ordinary results even when the observer's token budget is small.
const EXACT_MIN_CHAR_LIMIT = 256 * 1024;
const EXACT_CHARS_PER_TOKEN = 32;

/**
 * tokenx never counts a non-whitespace segment as fewer than one token per 8 UTF-16
 * chars, so a prefix with more non-whitespace chars than `maxTokens * 8` is over budget.
 */
const MAX_CHARS_PER_TOKEN = 8;

/** Room in the window for the truncation notice and for segments tokenx counts above the floor. */
const WINDOW_HEADROOM_CHARS = 256;

const WS = 0;
const PUNCT = 1;
const WORD = 2;
const CHAR_CLASS = new Uint8Array(128).fill(WORD);
for (const c of ' \t\n\r\v\f') CHAR_CLASS[c.charCodeAt(0)] = WS;
for (const c of '.,!?;(){}[]<>:/\\|@#$%^&*+=`~_"-') CHAR_CLASS[c.charCodeAt(0)] = PUNCT;

/** Same set as the regex `\s`, which is what tokenx splits words on. */
function isWhitespaceCode(code: number): boolean {
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** tokenx counts a whitespace run as 1 token when it holds a newline followed by more whitespace (indentation, blank lines). */
function runTokens(kind: number, length: number, onlyDigits: boolean, structured: boolean): number {
  if (kind === WS) return structured ? 1 : 0;
  if (length <= 3) return 1;
  if (kind === PUNCT) return Math.ceil(length / 2);
  return onlyDigits ? Math.ceil(length / 3) : Math.ceil(length / 6);
}

/**
 * One allocation-free pass: an approximate token count of the whole text (tokenx's
 * rules for ASCII; non-ASCII words count as English, so accented and Cyrillic text
 * is undercounted and CJK much more so; used only for the "~N tokens" total)
 * and the index just past the first `nonWhitespaceLimit` non-whitespace chars.
 */
function scanText(text: string, nonWhitespaceLimit: number): { approx: number; windowEnd: number } {
  let approx = 0;
  let nonWhitespace = 0;
  let windowEnd = -1;
  let kind = -1;
  let length = 0;
  let onlyDigits = true;
  let structured = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const cls = code < 128 ? CHAR_CLASS[code]! : isWhitespaceCode(code) ? WS : WORD;
    if (cls !== kind) {
      if (length) approx += runTokens(kind, length, onlyDigits, structured);
      kind = cls;
      length = 0;
      onlyDigits = true;
      structured = false;
    } else if (cls === WS && text.charCodeAt(i - 1) === 10) {
      structured = true;
    }
    length++;
    if (cls !== WS) nonWhitespace++;
    if (code < 48 || code > 57) onlyDigits = false;
    if (windowEnd < 0 && nonWhitespace > nonWhitespaceLimit) windowEnd = i + 1;
  }
  if (length) approx += runTokens(kind, length, onlyDigits, structured);
  return { approx, windowEnd: windowEnd < 0 ? text.length : windowEnd };
}

const PREFIX_CHUNK_MIN_LENGTH = 256;

function isAsciiAlphanumeric(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isSplitWhitespace(code: number): boolean {
  return code === 32 || code === 10 || code === 9 || code === 13;
}

function isTokenxWhitespace(code: number): boolean {
  return code < 128 ? CHAR_CLASS[code] === WS : isWhitespaceCode(code);
}

/**
 * Returns a function that counts `estimateTokenCount(text.slice(0, end) + suffix)` without rescanning the
 * whole prefix on every call.
 *
 * tokenx splits text into segments on whitespace and punctuation runs and sums a per-segment estimate.
 * Letters and digits are never separators and whitespace always is, so the position between an ASCII
 * letter or digit and a following whitespace character is always a segment boundary: the count of any
 * string that shares the text up to such a position equals the count before it plus the count after it.
 * The text is cut at those boundaries once, and each call only rescans the chunk it ends in.
 *
 * Long whitespace runs (padding) are one segment that tokenx counts as 1 token when it holds a newline
 * followed by more whitespace, else 0. Their start is a boundary, and a prefix that ends inside one is
 * counted from a few characters that keep that rule's outcome instead of from the whole run.
 */
function createPrefixTokenCounter(text: string): (end: number, suffix?: string) => number {
  const boundaries: number[] = [0];
  const tokensBefore: number[] = [0];
  // For a boundary that starts a long whitespace run: where the run ends, and the first index at which a
  // prefix of the run holds a newline followed by whitespace (Infinity when it never does).
  const runEnds = new Map<number, { end: number; structuredFrom: number }>();
  let chunkStart = 0;
  let runningTokens = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isTokenxWhitespace(code) && (i === 0 || !isTokenxWhitespace(text.charCodeAt(i - 1)))) {
      let runEnd = i + 1;
      let structuredFrom = Infinity;
      while (runEnd < text.length && isTokenxWhitespace(text.charCodeAt(runEnd))) {
        if (structuredFrom === Infinity && text.charCodeAt(runEnd - 1) === 10) structuredFrom = runEnd + 1;
        runEnd++;
      }
      if (runEnd - i >= PREFIX_CHUNK_MIN_LENGTH) {
        if (i > chunkStart) {
          runningTokens += estimateTokenCount(text.slice(chunkStart, i));
          boundaries.push(i);
          tokensBefore.push(runningTokens);
        }
        runEnds.set(i, { end: runEnd, structuredFrom });
        runningTokens += structuredFrom <= runEnd ? 1 : 0;
        chunkStart = runEnd;
        // The run's end is a boundary only for prefixes that continue past it: a suffix that starts with
        // whitespace would join the run. The lookup below falls back to the run for those.
        if (runEnd < text.length) {
          boundaries.push(runEnd);
          tokensBefore.push(runningTokens);
        }
        i = runEnd - 1;
        continue;
      }
    }
    if (
      i - chunkStart >= PREFIX_CHUNK_MIN_LENGTH &&
      isSplitWhitespace(code) &&
      isAsciiAlphanumeric(text.charCodeAt(i - 1))
    ) {
      runningTokens += estimateTokenCount(text.slice(chunkStart, i));
      boundaries.push(i);
      tokensBefore.push(runningTokens);
      chunkStart = i;
    }
  }

  return (end, suffix = '') => {
    let low = 0;
    let high = boundaries.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (boundaries[mid]! < end || (boundaries[mid] === end && !runEnds.has(boundaries[mid - 1]!))) low = mid;
      else high = mid - 1;
    }
    const start = boundaries[low]!;
    const run = runEnds.get(start);
    if (run && end > start && end <= run.end) {
      // Stand-in for text.slice(start, end): whitespace that is structured exactly when that prefix is, and
      // that ends in a newline exactly when it does, so a suffix starting with whitespace joins it the same way.
      const stand = end >= run.structuredFrom ? '\n ' : text.charCodeAt(end - 1) === 10 ? '\n' : ' ';
      return tokensBefore[low]! + estimateTokenCount(stand + suffix);
    }
    return tokensBefore[low]! + estimateTokenCount(text.slice(start, end) + suffix);
  };
}

/**
 * Cuts `text` to fit `maxTokens` and says how many tokens were dropped. Oversized
 * results are scanned once for an approximate total, and only a bounded prefix is
 * tokenized. The prefix ends by non-whitespace content, so whitespace padding never hides text.
 */
export function truncateStringByTokens(text: string, maxTokens: number): string {
  if (!text || maxTokens <= 0) {
    return '';
  }

  let searchEnd = text.length;
  let approximateTotal: number | undefined;
  if (text.length > Math.max(EXACT_MIN_CHAR_LIMIT, maxTokens * EXACT_CHARS_PER_TOKEN)) {
    const scan = scanText(text, maxTokens * MAX_CHARS_PER_TOKEN + WINDOW_HEADROOM_CHARS);
    // Text with too few non-whitespace chars to exceed the budget is counted exactly, so it can pass unchanged.
    if (scan.windowEnd < text.length) {
      searchEnd = scan.windowEnd;
      approximateTotal = scan.approx;
    }
  }

  const countPrefixTokens = createPrefixTokenCounter(text.slice(0, searchEnd));
  const totalTokens = approximateTotal ?? countPrefixTokens(text.length);
  if (approximateTotal === undefined && totalTokens <= maxTokens) {
    return text;
  }

  // The truncation marker starts with a newline, so the candidate's count only rescans the chunk where
  // the visible text ends.
  const buildCandidate = (sliceEnd: number) => {
    const visibleEnd = safeSlice(text, sliceEnd).length;
    const suffix = `\n... [truncated ~${Math.max(0, totalTokens - countPrefixTokens(visibleEnd))} tokens]`;
    return { visibleEnd, suffix, tokens: countPrefixTokens(visibleEnd, suffix) };
  };

  let low = 0;
  let high = searchEnd;
  let best = buildCandidate(0);

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = buildCandidate(mid);

    if (candidate.tokens <= maxTokens) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return text.slice(0, best.visibleEnd) + best.suffix;
}

export function formatToolResultForObserver(
  value: unknown,
  options?: {
    maxTokens?: number;
  },
): string {
  const serialized = stringifyToolResult(value);
  const maxTokens = options?.maxTokens ?? DEFAULT_OBSERVER_TOOL_RESULT_MAX_TOKENS;
  return truncateStringByTokens(serialized, maxTokens);
}
