import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import type { EditorState, Extension } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

// After a space or bracket only, so an email address like `team@mastra.ai` stays text.
const fileQuery = /(?:^|[\s([])@([^\s`@]*)$/;
const queryChars = /^[^\s`@]*$/;
const code = /^(?:FencedCode|CodeBlock|InlineCode|CodeText)$/;

function insideCode(state: EditorState, pos: number) {
  for (let node = syntaxTree(state).resolveInner(pos, -1); node.parent; node = node.parent) {
    if (code.test(node.name)) return true;
  }
  return false;
}

/** The path as inline code, with a longer fence when the path itself holds a backtick. */
export function inlineCodePath(path: string) {
  if (!path.includes('`')) return `\`${path}\``;
  const longestRun = Math.max(...(path.match(/`+/g) ?? []).map(run => run.length));
  const fence = '`'.repeat(longestRun + 1);
  return `${fence} ${path} ${fence}`;
}

const fileOption = (path: string): Completion => ({
  label: path,
  type: 'file',
  apply: (view: EditorView, _completion: Completion, from: number, to: number) => {
    const insert = inlineCodePath(path);
    view.dispatch({
      changes: { from: from - 1, to, insert },
      selection: { anchor: from - 1 + insert.length },
      scrollIntoView: true,
      userEvent: 'input.complete',
    });
  },
});

/**
 * Typing `@` suggests the given paths, matched fuzzily in CodeMirror's own completion filter: `@extbl` finds
 * `examples/table.md`. Language data, like the slash commands, so all suggestions share one autocomplete.
 */
export function fileReferences(files: readonly string[]): Extension {
  const options = files.map(fileOption);
  const source = (context: CompletionContext): CompletionResult | null => {
    if (context.state.readOnly) return null;
    const line = context.state.doc.lineAt(context.pos);
    const match = fileQuery.exec(context.state.sliceDoc(line.from, context.pos));
    if (!match) return null;
    const from = context.pos - (match[1]?.length ?? 0);
    if (insideCode(context.state, from - 1)) return null;
    return { from, options, validFor: queryChars };
  };
  return markdownLanguage.data.of({ autocomplete: source });
}
