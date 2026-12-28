// A dash only counts with spaces around it, so "User-facing copy" keeps its first word.
const LABEL =
  /^(?:user|me|you|suggestion|suggested (?:message|prompt|reply)|next (?:message|prompt))(?:\s*[:>]|\s+-)\s*/i;
const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['“', '”'],
  ['‘', '’'],
];

function unwrapQuotes(text: string): string {
  for (const [open, close] of QUOTE_PAIRS) {
    if (text.length > 1 && text.startsWith(open) && text.endsWith(close)) {
      return text.slice(open.length, -close.length).trim();
    }
  }
  return text;
}

// Reasoning some models write into their answer. The opening tag can be missing when their chat template adds it,
// and the closing one when the reply was cut off.
const THINKING = /^[\s\S]*<\/think>|<think>[\s\S]*$/g;
// A terminal escape sequence: CSI (colors, cursor moves), OSC (titles, links), or two characters.
const ESCAPE_SEQUENCE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]/g;
// Characters a composer can't show, or that make text read differently from what it says: control, bidi, zero-width
// (not the joiners, which emoji and some scripts need) and the invisible copies of ASCII called tags.
const UNSAFE = /(?![\n\t])[\p{Cc}\p{Bidi_Control}\u200b\u2060\ufeff\u{e0000}-\u{e007f}]/gu;

/**
 * The suggestion in a model's reply, or `null` when the reply holds none: the model answered `NONE`
 * or ran past `maxLength`. A long reply is dropped, not cut, since half a message is a worse
 * shortcut than none.
 */
export function sanitizePromptSuggestion(raw: string, maxLength: number): string | null {
  const firstLine = raw
    .replace(THINKING, '')
    .replace(ESCAPE_SEQUENCE, '')
    .replace(UNSAFE, '')
    .split('\n')
    .map(line => line.trim())
    .find(Boolean);
  if (!firstLine) return null;

  const text = unwrapQuotes(firstLine.replace(LABEL, '').trim()).replace(/\s+/g, ' ').trim();
  if (!text || /^none\.?$/i.test(text)) return null;
  if (text.length > maxLength) return null;
  return text;
}
