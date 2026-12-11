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
// Openings only the assistant writes. A user may well start with "Sure" or "I'll", so those pass.
const ASSISTANT_VOICE =
  /^(?:let me\b|here(?:'s| is| are)\b|as an ai\b|great question\b|happy to help\b|i(?:'d| would) be happy\b|i can help\b)/i;

function unwrapQuotes(text: string): string {
  for (const [open, close] of QUOTE_PAIRS) {
    if (text.length > 1 && text.startsWith(open) && text.endsWith(close)) {
      return text.slice(open.length, -close.length).trim();
    }
  }
  return text;
}

/**
 * The suggestion in a model's reply, or `null` when the reply holds none: the model answered
 * `NONE`, wrote as the assistant, or ran past `maxLength`. A long reply is dropped, not cut, since
 * half a message is a worse shortcut than none.
 */
export function sanitizePromptSuggestion(raw: string, maxLength: number): string | null {
  const withoutThinking = raw.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '');
  const firstLine = withoutThinking
    .split('\n')
    .map(line => line.trim())
    .find(Boolean);
  if (!firstLine) return null;

  const text = unwrapQuotes(firstLine.replace(LABEL, '').trim()).replace(/\s+/g, ' ').trim();
  if (!text || /^none\.?$/i.test(text)) return null;
  if (ASSISTANT_VOICE.test(text)) return null;
  if (text.length > maxLength) return null;
  return text;
}
