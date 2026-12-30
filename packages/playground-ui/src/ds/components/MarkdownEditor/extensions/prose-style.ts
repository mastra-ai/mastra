import { syntaxHighlighting } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { tagHighlighter, tags as t } from '@lezer/highlight';
import { syntaxTagStyles } from '@/ds/components/CodeEditor/highlight';
import '@/ds/components/MarkdownRenderer/markdown-renderer.css';

const proseHighlighter = tagHighlighter([
  ...syntaxTagStyles,
  { tag: t.heading1, class: 'cm-md-heading cm-md-h1' },
  { tag: t.heading2, class: 'cm-md-heading cm-md-h2' },
  { tag: t.heading3, class: 'cm-md-heading cm-md-h3' },
  { tag: [t.heading4, t.heading5, t.heading6], class: 'cm-md-heading' },
  { tag: t.strong, class: 'cm-md-strong' },
  { tag: t.emphasis, class: 'cm-md-emphasis' },
  { tag: t.strikethrough, class: 'cm-md-strike' },
  { tag: t.link, class: 'cm-md-link' },
  { tag: t.url, class: 'cm-md-url' },
  { tag: t.monospace, class: 'cm-md-code' },
  { tag: t.quote, class: 'cm-md-quote' },
  { tag: [t.processingInstruction, t.contentSeparator, t.labelName], class: 'cm-md-mark' },
]);

const proseTheme = EditorView.theme({
  '&.cm-editor': { fontSize: 'var(--markdown-size)' },
  // The editor grows with its text and never scrolls itself: the page, or DocumentEditor's body, scrolls it.
  // CodeMirror's `overflow-x: auto` still made the scroller a clipping box, which cut the caret at the left edge and
  // anything drawn past the text's box.
  '.cm-scroller': { overflow: 'visible' },
  '.cm-content': { lineHeight: 'var(--markdown-leading)' },
  '.cm-placeholder': { color: 'var(--placeholder)' },
  // Hidden but still laid out: the caret is measured against the widget beside it, and a display: none
  // placeholder has no box, so focusing an empty editor drew no caret.
  '.cm-line:has(.cm-md-slash-cue) .cm-placeholder': { position: 'absolute', visibility: 'hidden' },
  '.cm-md-link.cm-md-url, .cm-md-link.cm-md-mark': { color: 'var(--placeholder)', textDecoration: 'none' },
  '.cm-md-mark': { color: 'var(--placeholder)' },
  '.cm-md-bullet': { color: 'var(--muted-foreground)' },
  '.cm-line.cm-md-quote-line': {
    borderLeft: 'var(--markdown-quote-rule)',
    paddingLeft: 'var(--markdown-quote-inset)',
  },
  '.cm-line.cm-md-fence-line': {
    backgroundColor: 'var(--markdown-code-fill)',
    padding: '0 var(--markdown-code-inset-inline)',
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--markdown-code-size)',
    lineHeight: 'var(--markdown-code-leading)',
  },
  '.cm-line.cm-md-fence-start': {
    borderTopLeftRadius: 'var(--markdown-code-radius)',
    borderTopRightRadius: 'var(--markdown-code-radius)',
    paddingTop: 'var(--markdown-code-inset-block)',
  },
  '.cm-line.cm-md-fence-end': {
    borderBottomLeftRadius: 'var(--markdown-code-radius)',
    borderBottomRightRadius: 'var(--markdown-code-radius)',
    paddingBottom: 'var(--markdown-code-inset-block)',
  },
  '.cm-md-fence-line .cm-md-code': { backgroundColor: 'transparent', padding: '0', fontSize: 'inherit' },
  '.cm-line.cm-md-rule-line': {
    background: 'linear-gradient(var(--border), var(--border)) no-repeat center / 100% 1px',
  },
  '&.cm-editor .cm-completionDetail': { fontFamily: 'var(--font-mono)' },
});

export const proseStyle = [
  EditorView.editorAttributes.of({ class: 'mastra-markdown-editor' }),
  syntaxHighlighting(proseHighlighter),
  proseTheme,
];
