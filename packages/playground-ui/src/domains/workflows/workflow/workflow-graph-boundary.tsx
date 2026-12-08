import { safeStringify } from '@mastra/core/utils/safe-stringify';
import type { SerializedStepFlowEntry } from '@mastra/core/workflows';
import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button';
import { Code } from '@/ds/components/Code';
import { CopyButton } from '@/ds/components/CopyButton';
import { ErrorBoundary } from '@/ds/components/ErrorBoundary';
import { Txt } from '@/ds/components/Txt';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/utils/cn';

export function WorkflowGraphBoundary({
  stepGraph,
  children,
}: {
  stepGraph: SerializedStepFlowEntry[];
  children: ReactNode;
}) {
  if (stepGraph.length === 0) {
    return (
      <div className="p-4">
        <Txt variant="caption" tone="muted" role="status">
          This workflow has no steps to display.
        </Txt>
      </div>
    );
  }
  return (
    <ErrorBoundary
      resetKeys={[stepGraph]}
      fallback={({ error, reset }) => {
        const definition = safeStringify(stepGraph, 2);
        return (
          <div role="alert" className="nodrag nopan nowheel h-full overflow-auto p-4">
            <div className={cn(raisedSurfaceStyle, 'space-y-3 rounded-lg p-4')}>
              <Txt as="h3" variant="subheading" tone="ink">
                Graph unavailable
              </Txt>
              <Txt variant="caption" tone="muted">
                Studio could not display this workflow graph.
              </Txt>
              <Txt variant="meta" tone="muted" wrap="anywhere">
                {error.message}
              </Txt>
              <Button onClick={reset}>Try again</Button>
              <details>
                <summary className="cursor-pointer">
                  <Txt as="span" variant="caption" className="block">
                    View workflow definition
                  </Txt>
                </summary>
                <CopyButton content={definition} tooltip="Copy workflow definition" />
                <Code size="meta" overflow="wrap" className="mt-2 max-h-64" code={definition} />
              </details>
            </div>
          </div>
        );
      }}
    >
      {children}
    </ErrorBoundary>
  );
}
