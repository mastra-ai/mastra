import { Code } from '@/ds/components/Code';
import { CodeEditor } from '@/ds/components/CodeEditor';

/** What a Code Mode program returned: a string as text, anything else in the JSON viewer. */
export function CodeModeResultValue({ value }: { value: unknown }) {
  return typeof value === 'string' ? (
    <Code size="caption" overflow="wrap" inset className="max-h-60" data-testid="code-mode-result" code={value} />
  ) : (
    <CodeEditor data={value as Record<string, unknown>} data-testid="code-mode-result" />
  );
}
