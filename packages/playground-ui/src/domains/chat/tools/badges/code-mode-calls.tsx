import { CodeModeCallRow } from './code-mode-call-row';
import { CodeModeCallsRoot } from './code-mode-calls-root';

/** The nested calls of a Code Mode card: `<CodeModeCalls calls={…} />`, with `CodeModeCalls.Row` for one call. */
export const CodeModeCalls = Object.assign(CodeModeCallsRoot, { Row: CodeModeCallRow });
export type { CodeModeCallsRootProps as CodeModeCallsProps } from './code-mode-calls-root';
export type { CodeModeCallRowProps } from './code-mode-call-row';
