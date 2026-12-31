export interface StreamedArgs {
  /** The string arguments written so far, the one still being written included. */
  strings: Readonly<Record<string, string>>;
  /** The string argument the text stops inside of. */
  writing?: string;
}

const ESCAPES: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const WHITESPACE = /\s/;

/** Reads the JSON string opening at `from`; `end` is where it closes, absent when the text stops first. */
function readString(text: string, from: number): { value: string; end?: number } {
  let value = '';
  let at = from + 1;
  while (at < text.length) {
    const char = text[at];
    if (char === '"') return { value, end: at + 1 };
    if (char !== '\\') {
      let run = at + 1;
      while (run < text.length && text[run] !== '"' && text[run] !== '\\') run++;
      value += text.slice(at, run);
      at = run;
      continue;
    }
    const escaped = text[at + 1];
    if (escaped === undefined) return { value };
    if (escaped !== 'u') {
      value += ESCAPES[escaped] ?? escaped;
      at += 2;
      continue;
    }
    const hex = text.slice(at + 2, at + 6);
    if (hex.length < 4) return { value };
    value += String.fromCharCode(parseInt(hex, 16));
    at += 6;
  }
  return { value };
}

/** Where a value that isn't a string ends: the comma or brace after it, whatever it nests. */
function skipValue(text: string, from: number): number | undefined {
  let depth = 0;
  for (let at = from; at < text.length; at++) {
    const char = text[at];
    if (char === '"') {
      const { end } = readString(text, at);
      if (end === undefined) return undefined;
      at = end - 1;
    } else if (char === '{' || char === '[') depth++;
    else if (depth === 0 && (char === ',' || char === '}')) return at;
    else if (char === '}' || char === ']') depth--;
  }
  return undefined;
}

/**
 * The string arguments of a tool call whose JSON is still streaming, which may stop anywhere.
 * Only the object's own fields count: a `path` nested in another argument is not the call's.
 */
export function streamedArgs(argsText: string): StreamedArgs {
  const strings: Record<string, string> = {};
  const nextIs = (from: number) => {
    let at = from;
    while (at < argsText.length && WHITESPACE.test(argsText[at] ?? '')) at++;
    return at;
  };

  let at = nextIs(0);
  if (argsText[at] !== '{') return { strings };
  while (at < argsText.length) {
    at = nextIs(at + 1);
    if (argsText[at] !== '"') break;
    const key = readString(argsText, at);
    if (key.end === undefined) break;
    at = nextIs(key.end);
    if (argsText[at] !== ':') break;
    at = nextIs(at + 1);
    if (argsText[at] === '"') {
      const value = readString(argsText, at);
      strings[key.value] = value.value;
      if (value.end === undefined) return { strings, writing: key.value };
      at = nextIs(value.end);
    } else {
      const end = skipValue(argsText, at);
      if (end === undefined) break;
      at = end;
    }
    if (argsText[at] !== ',') break;
  }
  return { strings };
}

/** Whether a call's arguments arrived whole. Until then a call has none, or an empty object. */
export function hasParsedArgs(args: unknown): args is Record<string, unknown> {
  return typeof args === 'object' && args !== null && Object.keys(args).length > 0;
}

/** A call's arguments as far as they can be put in words: a string argument still being written is left out. */
export function argsSoFar({ args, argsText }: { args?: unknown; argsText: string }): unknown {
  if (hasParsedArgs(args) || !argsText) return args;
  const { strings, writing } = streamedArgs(argsText);
  return Object.fromEntries(Object.entries(strings).filter(([key]) => key !== writing));
}
