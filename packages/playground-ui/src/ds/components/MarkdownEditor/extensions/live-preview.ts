import { syntaxTree } from '@codemirror/language';
import type { EditorState, Line, Range, SelectionRange } from '@codemirror/state';
import { Decoration, ViewPlugin, WidgetType } from '@codemirror/view';
import type { DecorationSet, EditorView, ViewUpdate } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { blockMarksEnd, blockMarksShown } from './block-marks';
import { linkFromNode, linkMarksShown } from './links';

type Span = { from: number; to: number };

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }

  toDOM() {
    const bullet = document.createElement('span');
    bullet.className = 'cm-md-bullet';
    // oxlint-disable-next-line playground-ui/no-text-separators -- a list bullet, not a separator between fields
    bullet.textContent = '•';
    return bullet;
  }
}

const hiddenMark = Decoration.replace({});
const bulletMark = Decoration.replace({ widget: new BulletWidget() });
const lineDecorations = new Map<string, Decoration>();

const lineDecoration = (className: string) => {
  let decoration = lineDecorations.get(className);
  if (!decoration) {
    decoration = Decoration.line({ class: className });
    lineDecorations.set(className, decoration);
  }
  return decoration;
};

const inlineMarkParents: Record<string, readonly string[]> = {
  EmphasisMark: ['Emphasis', 'StrongEmphasis'],
  StrikethroughMark: ['Strikethrough'],
  CodeMark: ['InlineCode'],
};

const touches = (selection: readonly SelectionRange[], scope: Span) =>
  selection.some(range => range.from <= scope.to && range.to >= scope.from);

const leadingBlanks = (text: string) => text.length - text.trimStart().length;

/** How much of the line is an indented code block's own indentation: its first four columns, as the renderer drops. */
function codeIndentLength(text: string) {
  let column = 0;
  let length = 0;
  for (const char of text) {
    if (column >= 4 || (char !== ' ' && char !== '\t')) break;
    column = char === '\t' ? column + 4 - (column % 4) : column + 1;
    length++;
  }
  return length;
}

function headerMarkSpan(state: EditorState, mark: SyntaxNode, heading: SyntaxNode): Span {
  const line = state.doc.lineAt(mark.from);
  if (mark.from === heading.from) {
    return { from: mark.from, to: mark.to + leadingBlanks(state.sliceDoc(mark.to, line.to)) };
  }
  const before = state.sliceDoc(line.from, mark.from);
  return { from: mark.from - (before.length - before.trimEnd().length), to: mark.to };
}

function previewDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const selection = view.hasFocus ? state.selection.ranges : [];
  const decorations: Range<Decoration>[] = [];
  const lineClasses = new Map<number, Set<string>>();

  const addLineClass = (lineStart: number, className: string) => {
    const classes = lineClasses.get(lineStart) ?? new Set<string>();
    classes.add(className);
    lineClasses.set(lineStart, classes);
  };

  const decorateLines = (block: Span, visible: Span, className: string) => {
    const first = state.doc.lineAt(Math.max(block.from, visible.from));
    const last = state.doc.lineAt(Math.min(block.to, visible.to));
    for (let number = first.number; number <= last.number; number++) {
      addLineClass(state.doc.line(number).from, className);
    }
  };

  const hideUnlessTouched = (span: Span, scope: Span) => {
    if (!touches(selection, scope)) decorations.push(hiddenMark.range(span.from, span.to));
  };

  // Block marks stay hidden while the caret is in the line, so its text doesn't jump sideways, unless the editor
  // reveals the markup of the lines being edited.
  const hideBlockMark = (span: Span, line: Line, decoration = hiddenMark) => {
    const end = blockMarksEnd(state, line);
    if (end === undefined || !blockMarksShown(state, line, end, selection)) {
      decorations.push(decoration.range(span.from, span.to));
    }
  };

  // A top-level indented block's indentation is its markup, like a fence, so it hides unless the caret is on the line.
  // Nested in a list or quote, the indentation is shared with the container, so it stays.
  const hideCodeIndent = (block: SyntaxNode, visible: Span) => {
    if (block.parent?.name !== 'Document') return;
    const first = state.doc.lineAt(Math.max(block.from, visible.from));
    const last = state.doc.lineAt(Math.min(block.to, visible.to));
    for (let number = first.number; number <= last.number; number++) {
      const line = state.doc.line(number);
      const length = codeIndentLength(line.text);
      if (length) hideUnlessTouched({ from: line.from, to: line.from + length }, line);
    }
  };

  for (const visible of view.visibleRanges) {
    syntaxTree(state).iterate({
      from: visible.from,
      to: visible.to,
      enter: ref => {
        const { name } = ref;
        // An indented code block draws as a fenced one: a block, not each line as inline code.
        if (name === 'FencedCode' || name === 'CodeBlock') {
          decorateLines(ref, visible, 'cm-md-fence-line');
          if (ref.from >= visible.from) addLineClass(state.doc.lineAt(ref.from).from, 'cm-md-fence-start');
          if (ref.to <= visible.to) addLineClass(state.doc.lineAt(ref.to).from, 'cm-md-fence-end');
          if (name === 'CodeBlock') hideCodeIndent(ref.node, visible);
          return false;
        }
        if (name === 'Blockquote') {
          decorateLines(ref, visible, 'cm-md-quote-line');
          return;
        }
        const node = ref.node;
        if (name === 'Link') {
          const link = linkFromNode(state, node);
          if (link && !linkMarksShown(link, selection)) {
            decorations.push(hiddenMark.range(link.from, link.textFrom), hiddenMark.range(link.textTo, link.to));
          }
          return;
        }
        const line = state.doc.lineAt(ref.from);
        if (name === 'HorizontalRule') {
          if (!touches(selection, line)) {
            decorations.push(hiddenMark.range(ref.from, ref.to));
            addLineClass(line.from, 'cm-md-rule-line');
          }
          return;
        }
        const parent = node.parent;
        if (!parent) return;
        if (name === 'HeaderMark' && parent.name.startsWith('ATXHeading')) {
          // A closing `#` shows with the caret on the line, so typing at the end never lands behind hidden text.
          const span = headerMarkSpan(state, node, parent);
          if (node.from === parent.from) hideBlockMark(span, line);
          else hideUnlessTouched(span, line);
        } else if (name === 'QuoteMark') {
          const blank = Math.min(1, leadingBlanks(state.sliceDoc(ref.to, line.to)));
          hideBlockMark({ from: ref.from, to: ref.to + blank }, line);
        } else if (name === 'ListMark' && parent.parent?.name === 'BulletList') {
          hideBlockMark(ref, line, bulletMark);
        } else if (inlineMarkParents[name]?.includes(parent.name)) {
          hideUnlessTouched(ref, parent);
        }
      },
    });
  }

  for (const [lineStart, classes] of lineClasses) {
    decorations.push(lineDecoration([...classes].join(' ')).range(lineStart));
  }
  return Decoration.set(decorations, true);
}

export const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = previewDecorations(view);
    }

    update(update: ViewUpdate) {
      const treeChanged = syntaxTree(update.startState) !== syntaxTree(update.state);
      // A reconfigure can switch the active-line markup on or off with the caret where it was.
      const reconfigured = update.transactions.some(transaction => transaction.reconfigured);
      if (
        update.docChanged ||
        update.selectionSet ||
        update.focusChanged ||
        update.viewportChanged ||
        treeChanged ||
        reconfigured
      ) {
        this.decorations = previewDecorations(update.view);
      }
    }
  },
  { decorations: plugin => plugin.decorations },
);
