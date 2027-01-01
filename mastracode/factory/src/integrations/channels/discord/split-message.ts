const MESSAGE_MAX = 2000;
const CODE_END = '\n```';
/** Longer lines are cut. Shorter than a message, to leave room for the code block to open again above the line. */
const LINE_MAX = 1900;
/** What a line isn't cut inside of: links and inline code. */
const WHOLE = /\[[^\]]*\]\([^\s)]*\)|https?:\/\/\S+|`[^`]+`/g;

/**
 * Splits text written in Discord's markdown into messages that fit, between lines where possible. A
 * code block that goes on in the next message is closed in the one and opened again in the other.
 */
export function splitMessage(text: string): string[] {
  if (text.length <= MESSAGE_MAX) return [text];
  const messages: string[] = [];
  let message = '';
  /** How the code block we are in opened, e.g. "```ts". Empty outside of one. */
  let code = '';
  const lines = text.trimEnd().split('\n');
  for (const [lineIndex, line] of lines.entries()) {
    for (const [pieceIndex, piece] of splitLine(line).entries()) {
      const isFence = piece.split('```').length % 2 === 0;
      let end = message.length + 1 + piece.length;
      // A code block that opens here needs its first line with it, or it would show up empty.
      if (isFence && !code) end += 1 + Math.min(lines[lineIndex + 1]?.length ?? 0, LINE_MAX);
      const room = isFence && code ? MESSAGE_MAX : MESSAGE_MAX - CODE_END.length;
      // The rest of a cut line always starts a message, so no line break is added to it.
      if (message && (end > room || pieceIndex > 0)) {
        messages.push(code ? message + CODE_END : message);
        message = code;
      }
      message = message ? `${message}\n${piece}` : piece;
      if (isFence) code = code ? '' : (/```\S{0,20}$/.exec(piece)?.[0] ?? '```');
    }
  }
  return [...messages, message];
}

/** Cuts a line that is too long after a space, or anywhere if its second half has none. */
function splitLine(line: string): string[] {
  if (line.length <= LINE_MAX) return [line];
  const afterSpace = line.lastIndexOf(' ', LINE_MAX - 1) + 1;
  // One emoji can be several characters to JavaScript, and a segment holds all of them.
  const end = afterSpace > LINE_MAX / 2 ? afterSpace : new Intl.Segmenter().segment(line).containing(LINE_MAX)!.index;
  const whole = [...line.matchAll(WHOLE)].find(({ index, 0: match }) => index < end && end < index + match.length);
  const cut = whole?.index || end || LINE_MAX;
  return [line.slice(0, cut), ...splitLine(line.slice(cut))];
}
