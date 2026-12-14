import type { ReactNode } from 'react';

/**
 * The trailing cell of a span row (tree or timeline): one grid cell, whatever the host renders. Several
 * nodes (a fragment, an array) sit side by side in it instead of each taking a cell of the row and
 * wrapping under the span name; a single element still fills the cell.
 */
export function SpanRowTrailing({ children }: { children: ReactNode }) {
  return (
    <div data-slot="span-row-trailing" className="grid grid-flow-col">
      {children}
    </div>
  );
}
