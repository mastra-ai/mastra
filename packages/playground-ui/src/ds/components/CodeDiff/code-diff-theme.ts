import { registerCustomCSSVariableTheme } from '@pierre/diffs';

/**
 * The diff highlighter paints with the same `--syntax-*` roles as `CodeBlock` and the editors, so a file reads
 * in one palette whether it is shown whole or as a diff. Each shiki token class points at a role variable; the
 * roles flip with the theme in CSS, so one highlighter theme serves dark and light. The groups follow
 * `syntaxTagStyles` (CodeEditor/highlight.ts): names, numbers and properties are `name`; functions, types and
 * attributes are definitions, painted with `link`.
 */
export const CODE_DIFF_SYNTAX_THEME = 'mastra-syntax';

registerCustomCSSVariableTheme(CODE_DIFF_SYNTAX_THEME, {
  foreground: 'var(--foreground)',
  background: 'var(--card)',
  'token-comment': 'var(--placeholder)',
  'token-string': 'var(--syntax-string)',
  'token-string-expression': 'var(--syntax-string)',
  'token-constant': 'var(--syntax-name)',
  'token-keyword': 'var(--syntax-keyword)',
  'token-function': 'var(--syntax-link)',
  'token-parameter': 'var(--foreground)',
  'token-punctuation': 'var(--foreground)',
  'token-link': 'var(--syntax-link)',
  'token-inserted': 'var(--success-indicator)',
  'token-deleted': 'var(--destructive-indicator)',
  'token-changed': 'var(--warning-indicator)',
});
