import { syntaxTree } from '@codemirror/language';
import type { ChangeSpec, EditorState, Line, StateCommand, TransactionSpec } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

export type BlockId =
  | 'text'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'bullet'
  | 'numbered'
  | 'task'
  | 'quote'
  | 'code'
  | 'table'
  | 'divider';

type BlockBase = {
  id: BlockId;
  label: string;
  /** The markdown that makes this block, shown beside it so the menu teaches the syntax. */
  markdown: string;
  /** Words a slash search matches by prefix, besides the label. */
  terms: readonly string[];
};

/** A block that a line turns into by changing its prefix, keeping the text after it. */
export type LineBlock = BlockBase & { kind: 'line'; prefix: string; keepsIndent?: boolean };

/** A block inserted whole, replacing an empty line. `select` is relative to the insertion. */
export type InsertBlock = BlockBase & { kind: 'insert'; insert: string; select: { anchor: number; head: number } };

export type Block = LineBlock | InsertBlock;

const text: LineBlock = {
  kind: 'line',
  id: 'text',
  label: 'Text',
  markdown: '',
  terms: ['paragraph', 'plain'],
  prefix: '',
};

const typedLineBlocks: readonly (LineBlock & { pattern: RegExp })[] = [
  {
    kind: 'line',
    id: 'h1',
    label: 'Heading 1',
    markdown: '#',
    terms: ['h1', '#', 'title'],
    prefix: '# ',
    pattern: /^ {0,3}#(?:\s|$)/,
  },
  {
    kind: 'line',
    id: 'h2',
    label: 'Heading 2',
    markdown: '##',
    terms: ['h2', '##', 'subheading'],
    prefix: '## ',
    pattern: /^ {0,3}##(?:\s|$)/,
  },
  {
    kind: 'line',
    id: 'h3',
    label: 'Heading 3',
    markdown: '###',
    terms: ['h3', '###'],
    prefix: '### ',
    pattern: /^ {0,3}###(?:\s|$)/,
  },
  {
    kind: 'line',
    id: 'bullet',
    label: 'Bulleted list',
    markdown: '-',
    terms: ['bullet', 'ul', 'unordered', '-'],
    prefix: '- ',
    pattern: /^\s*[-*+]\s(?!\s*\[[ xX]\](?:\s|$))/,
    keepsIndent: true,
  },
  {
    kind: 'line',
    id: 'numbered',
    label: 'Numbered list',
    markdown: '1.',
    terms: ['ol', 'ordered', '1.'],
    prefix: '1. ',
    pattern: /^\s*\d{1,9}[.)]\s/,
    keepsIndent: true,
  },
  {
    kind: 'line',
    id: 'task',
    label: 'Task list',
    markdown: '- [ ]',
    terms: ['todo', 'checkbox', 'checklist', '[]', '-[]'],
    prefix: '- [ ] ',
    pattern: /^\s*[-*+]\s+\[[ xX]\](?:\s|$)/,
    keepsIndent: true,
  },
  {
    kind: 'line',
    id: 'quote',
    label: 'Quote',
    markdown: '>',
    terms: ['blockquote', '>'],
    prefix: '> ',
    pattern: /^ {0,3}>/,
  },
];

/** Every block a line can become, in menu order. */
export const lineBlocks: readonly LineBlock[] = [text, ...typedLineBlocks];

export const blocks: readonly Block[] = [
  ...lineBlocks,
  {
    kind: 'insert',
    id: 'code',
    label: 'Code block',
    markdown: '```',
    terms: ['codeblock', 'fence', 'snippet', '```'],
    insert: '```\n\n```',
    select: { anchor: 4, head: 4 },
  },
  {
    kind: 'insert',
    id: 'table',
    label: 'Table',
    markdown: '|',
    terms: ['grid', '|'],
    insert: '| Column | Column |\n| --- | --- |\n|  |  |',
    select: { anchor: 2, head: 8 },
  },
  {
    kind: 'insert',
    id: 'divider',
    label: 'Divider',
    markdown: '***',
    terms: ['hr', 'rule', 'separator', 'line', '---', '***'],
    // `***`, not `---`: under a paragraph, `---` would turn that paragraph into a heading.
    insert: '***\n',
    select: { anchor: 4, head: 4 },
  },
];

const structuralBlock = /^(?:FencedCode|CodeBlock|Table|HTMLBlock|CommentBlock|HorizontalRule|SetextHeading\d)$/;

const quoteMarks = /^\s*(?:>\s?)*/;

/** Code, tables, HTML, dividers and underlined headings keep their own syntax, so their lines never change block type. */
export function lineHoldsBlocks(state: EditorState, line: Line) {
  // Look past indentation and quote marks, so an indented code block or a quoted fence counts as code.
  const start = line.from + (quoteMarks.exec(line.text)?.[0].length ?? 0);
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(start, 1); node; node = node.parent) {
    if (structuralBlock.test(node.name)) return false;
  }
  return true;
}

const lineMark = /^(?:HeaderMark|QuoteMark|ListMark|TaskMarker)$/;
const blanksAt = (text: string, offset: number) => text.slice(offset).length - text.slice(offset).trimStart().length;

/** Where the line's own markup ends: the real `#`, `>`, list and task marks, not text that looks like them. */
export function linePrefixEnd(state: EditorState, line: Line) {
  let pos = line.from + blanksAt(line.text, 0);
  while (pos < line.to) {
    const node = syntaxTree(state).resolveInner(pos, 1);
    const openingHeaderMark = node.name !== 'HeaderMark' || node.parent?.from === node.from;
    if (node.from !== pos || !lineMark.test(node.name) || !openingHeaderMark) break;
    pos = node.to + blanksAt(line.text, node.to - line.from);
  }
  return pos;
}

/** The closing `#`s of a heading like `# Title #`, with the spaces before them. */
function closingHeaderMark(state: EditorState, line: Line) {
  const heading = syntaxTree(state).resolveInner(line.from + blanksAt(line.text, 0), 1).parent;
  const closing = heading?.name.startsWith('ATXHeading') ? heading.lastChild : null;
  if (!closing || closing.name !== 'HeaderMark' || closing.from === heading?.from) return undefined;
  const before = state.sliceDoc(line.from, closing.from);
  return { from: line.from + before.trimEnd().length, to: closing.to };
}

const deepHeading = /^ {0,3}#{4,6}(?:\s|$)/;

/** The block type of a line, or undefined when it is one this editor doesn't offer, such as a fourth-level heading. */
export function blockOfLine(state: EditorState, line: Line): LineBlock | undefined {
  if (!lineHoldsBlocks(state, line)) return undefined;
  const typed = typedLineBlocks.find(block => block.pattern.test(line.text));
  if (typed) return typed;
  return deepHeading.test(line.text) ? undefined : text;
}

/** Replaces the line's markup up to `prefixEnd` with the block's, keeping its text. */
function blockChanges(state: EditorState, line: Line, block: LineBlock, number: number, prefixEnd: number) {
  const indent = block.keepsIndent ? (/^\s*/.exec(line.text)?.[0] ?? '') : '';
  const insert = indent + (block.id === 'numbered' ? `${number}. ` : block.prefix);
  const changes: ChangeSpec[] = [{ from: line.from, to: prefixEnd, insert }];
  const closing = block.prefix.startsWith('#') ? undefined : closingHeaderMark(state, line);
  if (closing) changes.push(closing);
  return { changes, insert };
}

function selectedLines(state: EditorState) {
  const lines = new Map<number, Line>();
  for (const range of state.selection.ranges) {
    const last = state.doc.lineAt(range.to);
    const end = !range.empty && range.to === last.from ? last.number - 1 : last.number;
    for (let number = state.doc.lineAt(range.from).number; number <= end; number++) {
      lines.set(number, state.doc.line(number));
    }
  }
  return [...lines.values()];
}

/** The block type of the first selected line, the one a "Turn into" control reports. */
export function currentBlock(state: EditorState) {
  const [first] = selectedLines(state);
  return first && blockOfLine(state, first);
}

export const turnInto =
  (block: LineBlock): StateCommand =>
  ({ state, dispatch }) => {
    if (state.readOnly) return false;
    const lines = selectedLines(state);
    const changes: ChangeSpec[][] = [];
    for (const line of lines) {
      if (!lineHoldsBlocks(state, line) || (lines.length > 1 && line.text.trim() === '')) continue;
      changes.push(blockChanges(state, line, block, changes.length + 1, linePrefixEnd(state, line)).changes);
    }
    if (changes.length === 0) return false;
    dispatch(state.update({ changes, scrollIntoView: true, userEvent: 'input.format' }));
    return true;
  };

/** Replaces `/query`, typed at the start of a line from `slash` to `to`, with the block. */
export function blockAtSlash(state: EditorState, block: Block, slash: number, to: number): TransactionSpec {
  if (block.kind === 'insert') {
    return {
      changes: { from: slash, to, insert: block.insert },
      selection: { anchor: slash + block.select.anchor, head: slash + block.select.head },
    };
  }
  // The slash starts the line's text, so everything before it is markup, and it goes with the query.
  const line = state.doc.lineAt(slash);
  const { changes, insert } = blockChanges(state, line, block, 1, to);
  return { changes, selection: { anchor: line.from + insert.length } };
}
