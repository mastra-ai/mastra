const MESSAGE_MAX = 2000;
const CODE_END = '\n```';
/** Longer lines are cut. Shorter than a message, to leave room for the code block to open again above the line. */
const LINE_MAX = 1900;
/** What a line isn't cut inside of: links, inline code, and what Discord writes in angle brackets, such as mentions. */
const WHOLE = /\[[^\[\]]*\]\([^\s)]*\)|<[^\s<>]+>|https?:\/\/\S+|`[^`]+`/g;

/**
 * Splits text written in Discord's markdown into messages that fit, between lines where possible. A
 * code block that goes on in the next message is closed in the one and opened again in the other.
 * There is always at least one.
 */
export function splitMessage(text: string): string[] {
  if (text.length <= MESSAGE_MAX || !text.trim()) return [text];
  const messages: string[] = [];
  let message = '';
  /** How the code block we are in opened, e.g. "```ts". Empty outside of one. */
  let code = '';
  const pieces = text
    .trimEnd()
    .split('\n')
    .flatMap(line => splitLine(line).map((piece, index) => ({ piece, goesOn: index > 0 })));
  for (const [index, { piece, goesOn }] of pieces.entries()) {
    const isFence = piece.split('```').length % 2 === 0;
    let end = message.length + 1 + piece.length;
    // A code block that opens here needs its first line with it, or it would show up empty.
    if (isFence && !code) end += 1 + (pieces[index + 1]?.piece.length ?? 0);
    const room = isFence && code ? MESSAGE_MAX : MESSAGE_MAX - CODE_END.length;
    // The rest of a cut line always starts a message, so no line break is added to it.
    if (message && (end > room || goesOn)) {
      messages.push(code ? message + CODE_END : message);
      message = code;
    }
    message = message ? `${message}\n${piece}` : piece;
    if (isFence) code = code ? '' : (/```\S{0,20}$/.exec(piece)?.[0] ?? '```');
  }
  // Discord refuses a message of only spaces.
  return [...messages, message].filter(part => part.trim());
}

/** Cuts a line that is too long after a space, or anywhere if its second half has none. */
function splitLine(line: string): string[] {
  if (line.length <= LINE_MAX) return [line];
  // A link around the cut that fits in a message ends in here. Searching all of a very long line takes seconds.
  const near = line.slice(0, 2 * LINE_MAX);
  const afterSpace = near.lastIndexOf(' ', LINE_MAX - 1) + 1;
  // One emoji can be several characters to JavaScript, and a segment holds all of them.
  const end = afterSpace > LINE_MAX / 2 ? afterSpace : new Intl.Segmenter().segment(near).containing(LINE_MAX)!.index;
  const whole = [...near.matchAll(WHOLE)].find(({ index, 0: match }) => index < end && end < index + match.length);
  const cut = whole?.index || end || LINE_MAX;
  return [line.slice(0, cut), ...splitLine(line.slice(cut))];
}
