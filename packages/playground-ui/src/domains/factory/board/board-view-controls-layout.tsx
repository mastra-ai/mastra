import type { ReactNode } from 'react';

export function BoardViewControlsLayout({
  views,
  search,
  aside,
  editor,
}: {
  views: ReactNode;
  search: ReactNode;
  aside?: ReactNode;
  editor?: ReactNode;
}) {
  return (
    <div className="flex w-full min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-3">
        <div className="flex min-w-0 grow basis-80 flex-wrap items-center gap-3 max-sm:contents">{views}</div>
        {/* Holds the open search's room, so opening and closing it moves nothing else. */}
        <div className="flex max-w-60 min-w-48 flex-1 justify-end max-sm:max-w-none max-sm:min-w-0">{search}</div>
        {aside && <div className="shrink-0">{aside}</div>}
      </div>
      {editor}
    </div>
  );
}
