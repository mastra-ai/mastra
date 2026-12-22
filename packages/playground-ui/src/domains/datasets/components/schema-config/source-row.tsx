import type { ReactNode } from 'react';

/** A source's row: the "Import from" field, the source's own controls, then a note under them. */
export function SourceRow({
  importFrom,
  controls,
  note,
}: {
  importFrom: ReactNode;
  controls?: ReactNode;
  note?: ReactNode;
}) {
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-end gap-2">
        {importFrom}
        {controls}
      </div>
      {note}
    </div>
  );
}
