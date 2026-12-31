import { useEffect, useState } from 'react';
import { CodeBlock } from '@/ds/components/CodeBlock';
import { formatTypeScript } from '@/utils/formatting';

/**
 * A Code Mode program, highlighted. Models usually write it as one line, so it is pretty-printed; the
 * raw code shows while formatting runs, and when it fails (a program still streaming isn't valid yet).
 */
export function CodeModeProgram({ code }: { code: string }) {
  const [formattedCode, setFormattedCode] = useState(code);
  useEffect(() => {
    let cancelled = false;
    formatTypeScript(code)
      .then(pretty => {
        if (!cancelled) setFormattedCode(pretty);
      })
      .catch(() => {
        if (!cancelled) setFormattedCode(code);
      });
    return () => {
      cancelled = true;
    };
  }, [code]);

  return (
    <div data-testid="code-mode-program">
      <CodeBlock code={formattedCode} lang="typescript" />
    </div>
  );
}
