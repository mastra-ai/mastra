const SYNTAX_CHARACTERS = new Set('^$\\.*+?()[]{}|/');
const CONTROL_ESCAPES = new Map([
  ['\t', 't'],
  ['\n', 'n'],
  ['\v', 'v'],
  ['\f', 'f'],
  ['\r', 'r'],
]);
const OTHER_PUNCTUATORS = new Set(',-=<>#&!%:;@~\'`"');
const WHITE_SPACE_OR_LINE_TERMINATOR = /^[\t\v\f\uFEFF\p{Zs}\n\r\u2028\u2029]$/u;

const hex = (value: number, width: number) => value.toString(16).padStart(width, '0');

/**
 * `RegExp.escape` as specified in ES2025, for Node.js versions that lack it (Node 22). The build
 * routes psychoscript's `RegExp.escape` builtin here when the host has no native one, so programs
 * get the same result on every supported Node.js version.
 */
export function escapeRegExp(value: string): string {
  let escaped = '';
  for (const char of value) {
    const codePoint = char.codePointAt(0)!;
    if (escaped === '' && /^[0-9A-Za-z]$/.test(char)) {
      escaped += `\\x${hex(codePoint, 2)}`;
    } else if (SYNTAX_CHARACTERS.has(char)) {
      escaped += `\\${char}`;
    } else if (CONTROL_ESCAPES.has(char)) {
      escaped += `\\${CONTROL_ESCAPES.get(char)}`;
    } else if (
      OTHER_PUNCTUATORS.has(char) ||
      WHITE_SPACE_OR_LINE_TERMINATOR.test(char) ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      // Every code point that reaches here is in the Basic Multilingual Plane: one code unit.
      escaped += codePoint <= 0xff ? `\\x${hex(codePoint, 2)}` : `\\u${hex(codePoint, 4)}`;
    } else {
      escaped += char;
    }
  }
  return escaped;
}
