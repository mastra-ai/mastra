import { stringifyToolValue } from '@/ds/components/ai/tool-call';
import { Code } from '@/ds/components/Code';
import { CodeEditor } from '@/ds/components/CodeEditor';

/**
 * What a Code Mode program returned: an object or array in the JSON viewer, anything else as text.
 * The viewer draws a falsy value as empty, so `0`, `false` and `null` stay text.
 */
export function CodeModeResultValue({ value }: { value: unknown }) {
  return value !== null && typeof value === 'object' ? (
    <CodeEditor data={value as Record<string, unknown>} data-testid="code-mode-result" />
  ) : (
    <Code
      size="caption"
      overflow="wrap"
      inset
      className="max-h-60"
      data-testid="code-mode-result"
      code={stringifyToolValue(value)}
    />
  );
}
