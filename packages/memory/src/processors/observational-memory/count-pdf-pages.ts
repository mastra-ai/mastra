import { inflateSync } from 'node:zlib';

/**
 * Cheap, best-effort page count for an in-memory PDF.
 *
 * Reads the page tree's `/Count` (the largest one, which is the root) and falls back to counting
 * leaf `/Type /Page` objects. Modern PDFs often keep those objects inside compressed object
 * streams, so when the plain bytes hold neither, the FlateDecode object streams are inflated
 * (within a fixed output budget) and searched the same way.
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

  const direct = countPagesInText(text);
  if (direct !== undefined) return direct;

  const inflated = inflateObjectStreams(text, bytes);
  return inflated ? countPagesInText(inflated) : undefined;
}

const MAX_PAGE_COUNT = 100_000;
const DICT_WINDOW = 4096;
const MAX_PAGE_TREE_NODES = 1024;
const MAX_OBJECT_STREAMS = 256;
const MAX_INFLATED_BYTES = 16 * 1024 * 1024;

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

function inflateObjectStreams(text: string, bytes: Buffer): string | undefined {
  const parts: string[] = [];
  let budget = MAX_INFLATED_BYTES;
  let streams = 0;
  let nextEndstream = -1;

  for (const match of text.matchAll(/\/Type\s*\/ObjStm(?![A-Za-z0-9])/g)) {
    if (streams++ >= MAX_OBJECT_STREAMS || budget <= 0) break;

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
    if (nextEndstream === -1) break;
    const dataEnd = nextEndstream;

    try {
      const inflated = inflateSync(bytes.subarray(dataStart, dataEnd), { maxOutputLength: budget });
      budget -= inflated.length;
      parts.push(inflated.toString('latin1'));
    } catch {
      // Corrupt, truncated or over-budget stream: skip it and keep looking.
    }
  }

  return parts.length > 0 ? parts.join('\n') : undefined;
}
