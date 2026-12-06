import { inflateSync } from 'node:zlib';

/**
 * Cheap, best-effort page count for an in-memory PDF.
 *
 * Follows the newest trailer's `/Root` to the catalog and its page tree, and reads that tree's
 * `/Count`. A PDF saved with incremental updates keeps every earlier revision in its bytes, so
 * only the newest definition of each object counts. Modern PDFs often keep these objects inside
 * compressed object streams, which are inflated within a fixed output budget.
 *
 * When the page tree can't be resolved, or an object stream that may hold a newer definition of
 * it can't be read, a PDF with a single revision falls back to the largest
 * page tree `/Count`, then to counting leaf `/Type /Page` objects. A PDF with incremental
 * updates returns `undefined` instead, since its older page trees may hold deleted pages.
 *
 * PDF bytes reaching agent memory are untrusted: every scan is linear, dictionary lookups are
 * bounded to a window around each match, and inflation is capped, so a hostile file can't make
 * this slow or allocate without limit.
 *
 * @returns The page count, or `undefined` if the buffer isn't a PDF this can read.
 */
export function countPdfPages(buffer: Uint8Array): number | undefined {
  const bytes = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const text = bytes.toString('latin1');
  const header = text.indexOf('%PDF-');
  if (header === -1 || header > 1024) {
    return undefined;
  }

  let streams: ObjectStreams | undefined;
  const objectStreams = () => (streams ??= inflateObjectStreams(text, bytes));

  const active = countActivePageTree(text, objectStreams);
  if (active !== undefined) return active;
  if (hasIncrementalUpdates(text)) return undefined;

  const direct = countPagesInText(text);
  if (direct !== undefined) return direct;

  const inflated = objectStreams().streams;
  return inflated.length > 0 ? countPagesInText(inflated.map(stream => stream.text).join('\n')) : undefined;
}

const MAX_PAGE_COUNT = 100_000;
const DICT_WINDOW = 4096;
const MAX_PAGE_TREE_NODES = 1024;
const MAX_OBJECT_STREAMS = 256;
const MAX_INFLATED_BYTES = 16 * 1024 * 1024;
const MAX_OBJECT_CHARS = 4 * 1024 * 1024;

type ObjectStream = { text: string; position: number; first: number };

/**
 * Inflated object streams, plus where the last one that couldn't be read starts (-1 if none):
 * an object defined before that point may have a newer definition this parser can't see.
 */
type ObjectStreams = { streams: ObjectStream[]; lastUnreadable: number };

/**
 * Each saved revision ends with its own `startxref` and points back at the one before with
 * `/Prev`. A linearized PDF has two of each in a single revision.
 */
function hasIncrementalUpdates(text: string): boolean {
  const linearized = /\/Linearized(?![A-Za-z0-9])/.test(text.slice(0, DICT_WINDOW));
  let revisions = 0;
  for (const _ of text.matchAll(/startxref(?![A-Za-z0-9])/g)) {
    if (++revisions > 2) return true;
  }
  if (linearized) return false;
  return revisions > 1 || /\/Prev\s+\d/.test(text);
}

function countActivePageTree(text: string, objectStreams: () => ObjectStreams): number | undefined {
  const root = lastMatch(text, /\/Root\s+(\d{1,10})\s+(\d{1,5})\s+R(?![A-Za-z0-9])/g);
  if (!root) return undefined;

  const catalog = findNewestObject(text, Number(root[1]), Number(root[2]), objectStreams);
  const pagesRef = catalog?.match(/\/Pages\s+(\d{1,10})\s+(\d{1,5})\s+R(?![A-Za-z0-9])/);
  if (!pagesRef) return undefined;

  const pages = findNewestObject(text, Number(pagesRef[1]), Number(pagesRef[2]), objectStreams);
  const count = pages?.match(/\/Count\s+(\d{1,7})(?![\d.])/);
  const value = count ? Number(count[1]) : 0;
  return value > 0 && value <= MAX_PAGE_COUNT ? value : undefined;
}

function lastMatch(text: string, pattern: RegExp): RegExpExecArray | undefined {
  let last: RegExpExecArray | undefined;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) last = match;
  return last;
}

/**
 * The newest definition of object `id gen`: the last `id gen obj` in the plain bytes, or a later
 * object stream that holds it, since an incremental update appends its objects after the old ones.
 */
function findNewestObject(
  text: string,
  id: number,
  gen: number,
  objectStreams: () => ObjectStreams,
): string | undefined {
  const plain = lastMatch(text, new RegExp(`(?<![0-9])${id}\\s+${gen}\\s+obj(?![A-Za-z0-9])`, 'g'));
  let found: { text: string; position: number } | undefined;
  if (plain) {
    const end = text.indexOf('endobj', plain.index);
    const limit = plain.index + MAX_OBJECT_CHARS;
    found = { text: text.slice(plain.index, end === -1 ? limit : Math.min(end, limit)), position: plain.index };
  }

  // Objects in object streams always have generation 0.
  if (gen !== 0) return found?.text;
  const { streams, lastUnreadable } = objectStreams();
  for (const stream of streams) {
    if (found && stream.position < found.position) continue;
    const object = objectInStream(stream, id);
    if (object !== undefined) found = { text: object, position: stream.position };
  }
  // A stream after this definition that couldn't be read may hold a newer one.
  if (found && lastUnreadable > found.position) return undefined;
  return found?.text;
}

/** Reads object `id` from an object stream's header of `id offset` pairs. */
function objectInStream(stream: ObjectStream, id: number): string | undefined {
  const numbers = stream.text.slice(0, stream.first).match(/\d+/g) ?? [];
  for (let i = 0; i + 1 < numbers.length; i += 2) {
    if (Number(numbers[i]) !== id) continue;
    const start = stream.first + Number(numbers[i + 1]);
    const next = numbers[i + 3];
    const end = next === undefined ? stream.text.length : stream.first + Number(next);
    return start < end ? stream.text.slice(start, Math.min(end, start + MAX_OBJECT_CHARS)) : undefined;
  }
  return undefined;
}

function countPagesInText(text: string): number | undefined {
  let treeCount = 0;
  let treeNodes = 0;
  for (const match of text.matchAll(/\/Type\s*\/Pages(?![A-Za-z0-9])/g)) {
    if (treeNodes++ >= MAX_PAGE_TREE_NODES) break;
    const dict = enclosingDict(text, match.index);
    const count = dict && text.slice(dict.start, dict.end).match(/\/Count\s+(\d{1,7})(?![\d.])/);
    const value = count ? Number(count[1]) : 0;
    if (value > treeCount && value <= MAX_PAGE_COUNT) treeCount = value;
  }
  if (treeCount > 0) return treeCount;

  let leafCount = 0;
  for (const _ of text.matchAll(/\/Type\s*\/Page(?![A-Za-z0-9])/g)) {
    leafCount++;
    if (leafCount >= MAX_PAGE_COUNT) break;
  }
  return leafCount > 0 ? leafCount : undefined;
}

/** Finds the innermost `<< ... >>` around `index`, searching at most DICT_WINDOW each way. */
function enclosingDict(text: string, index: number): { start: number; end: number } | undefined {
  const start = Math.max(0, index - DICT_WINDOW);
  const end = Math.min(text.length, index + DICT_WINDOW);
  const tokens = /<<|>>/g;
  tokens.lastIndex = start;
  const open: number[] = [];

  for (let token = tokens.exec(text); token && token.index < end; token = tokens.exec(text)) {
    if (token[0] === '<<') {
      open.push(token.index);
      continue;
    }
    const opened = open.pop();
    if (opened !== undefined && opened < index && token.index > index) {
      return { start: opened, end: token.index + 2 };
    }
  }

  return undefined;
}

function inflateObjectStreams(text: string, bytes: Buffer): ObjectStreams {
  const parts: ObjectStream[] = [];
  let lastUnreadable = -1;
  let budget = MAX_INFLATED_BYTES;
  let streams = 0;
  let nextEndstream = -1;

  for (const match of text.matchAll(/\/Type\s*\/ObjStm(?![A-Za-z0-9])/g)) {
    if (streams++ >= MAX_OBJECT_STREAMS || budget <= 0) {
      // Streams past the limits stay unread, so nothing before them is known to be newest.
      lastUnreadable = text.length;
      break;
    }
    const previousUnreadable = lastUnreadable;
    lastUnreadable = match.index;

    const dict = enclosingDict(text, match.index);
    if (!dict) continue;
    const dictText = text.slice(dict.start, dict.end);
    if (!/\/FlateDecode(?![A-Za-z0-9])/.test(dictText) || /\/DecodeParms/.test(dictText)) continue;

    const keyword = /\s*stream(\r\n|\n|\r)/y;
    keyword.lastIndex = dict.end;
    if (!keyword.exec(text)) continue;

    const dataStart = keyword.lastIndex;
    // Reuse the last `endstream` found while it still lies ahead, so stream headers that share
    // one far-off `endstream` don't each rescan the file.
    if (nextEndstream < dataStart) nextEndstream = text.indexOf('endstream', dataStart);
    if (nextEndstream === -1) {
      lastUnreadable = text.length;
      break;
    }
    const dataEnd = nextEndstream;

    try {
      const inflated = inflateSync(bytes.subarray(dataStart, dataEnd), { maxOutputLength: budget });
      budget -= inflated.length;
      const first = dictText.match(/\/First\s+(\d{1,10})(?![\d.])/);
      parts.push({ text: inflated.toString('latin1'), position: match.index, first: first ? Number(first[1]) : 0 });
      lastUnreadable = previousUnreadable;
    } catch {
      // Corrupt, truncated or over-budget stream: skip it and keep looking.
    }
  }

  return { streams: parts, lastUnreadable };
}
