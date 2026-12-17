import type { ReactNode } from 'react';

export interface DatasetItemsToolbarProps {
  /** Left side: the search and the older-version notice. */
  start?: ReactNode;
  /** Right side: the selection menu, page actions and the New item menu. */
  end?: ReactNode;
}

/** The row above the items. It only places its slots; the actions wrap onto their own row when space runs out. */
export function DatasetItemsToolbar({ start, end }: DatasetItemsToolbarProps) {
  return (
    <div
      className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2 whitespace-nowrap"
      data-testid="dataset-items-toolbar"
    >
      {/* The search keeps a sane minimum width; when the actions do not fit next to it
          they wrap onto their own row instead of squeezing the search. */}
      <div className="flex min-w-64 flex-1 items-center gap-4">{start}</div>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-2">{end}</div>
    </div>
  );
}
