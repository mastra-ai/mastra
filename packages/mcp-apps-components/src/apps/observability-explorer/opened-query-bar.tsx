import { Txt } from '@mastra/playground-ui/components/Txt';
import { useState } from 'react';
import type { Args } from './opened';

/** The opened query's conditions the filter bar can't draw, above the list, with a way to show or clear them. */
export function OpenedQueryBar({ query, onClear }: { query: Args; onClear: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-border1 flex flex-col gap-1 border-b px-3 py-2">
      <div className="flex items-center gap-2">
        <Txt variant="body-sm" tone="muted">
          Also filtered by conditions from the conversation that the filter bar can't show.
        </Txt>
        <button type="button" className="text-body-sm underline" onClick={() => setOpen(v => !v)}>
          {open ? 'Hide' : 'Show'}
        </button>
        <button type="button" className="text-body-sm underline" onClick={onClear}>
          Clear
        </button>
      </div>
      {open && <pre className="text-ui-xs text-neutral3 max-h-40 overflow-auto">{JSON.stringify(query, null, 2)}</pre>}
    </div>
  );
}
