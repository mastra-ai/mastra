import type { ReactNode } from 'react';

export interface DatasetItemsLayoutProps {
  /** Above the list: `DatasetItems.Toolbar`. */
  toolbar?: ReactNode;
  /** The list, its skeleton, its empty state or its error, as the host picked. */
  list: ReactNode;
}

/** The items section of a dataset page. It owns no state and fetches nothing: it only places its slots. */
export function DatasetItemsLayout({ toolbar, list }: DatasetItemsLayoutProps) {
  return (
    <div className="grid h-full overflow-auto">
      <div className="flex h-full max-h-full min-h-0 max-w-full flex-col gap-4 overflow-y-auto px-6 pt-4">
        {toolbar}
        {list}
      </div>
    </div>
  );
}
