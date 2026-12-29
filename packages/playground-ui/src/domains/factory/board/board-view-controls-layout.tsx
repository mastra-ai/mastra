import type { ReactNode } from 'react';

/**
 * The toolbar's one row. On a narrow board, what is on it (`changes`) gets the row below; on a phone, so does the open
 * search, which has no room beside the view's name.
 */
export function BoardViewControlsLayout({
  view,
  changes,
  save,
  search,
  aside,
}: {
  /** The layout, the view and the filter button. */
  view: ReactNode;
  /** The filters and sort in use. */
  changes?: ReactNode;
  /** The control that keeps them, right after them. */
  save?: ReactNode;
  search: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <div className="@container w-full min-w-0">
      <div className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2">
        <div className="flex min-w-0 items-center gap-1 @max-lg:flex-1">{view}</div>
        {(changes || save) && (
          <div className="flex min-w-0 flex-1 items-start gap-1.5 @max-4xl:order-2 @max-4xl:basis-full @lg:flex-wrap">
            {/*
             * Save follows the last chip. On a phone the chips keep to one line that scrolls sideways, so many of them
             * don't push the cards off the screen, and Save holds the end of it. The padding leaves room for the focus
             * rings, and for the fades to end on nothing.
             */}
            <div className="contents @max-lg:-my-1 @max-lg:-ml-3 @max-lg:flex @max-lg:min-w-0 @max-lg:flex-1 @max-lg:[scrollbar-width:none] @max-lg:gap-1.5 @max-lg:overflow-x-auto @max-lg:mask-r-from-[calc(100%-1.5rem)] @max-lg:mask-l-from-[calc(100%-0.75rem)] @max-lg:py-1 @max-lg:pr-6 @max-lg:pl-3 @max-lg:*:shrink-0">
              {changes}
            </div>
            {save && <div className="shrink-0">{save}</div>}
          </div>
        )}
        {/* Holds the open search's room, so opening and closing it moves nothing else. */}
        <div className="ml-auto flex max-w-60 min-w-48 flex-1 justify-end @max-lg:max-w-none @max-lg:min-w-0 @max-lg:flex-none @max-lg:has-[[aria-expanded=true]]:order-1 @max-lg:has-[[aria-expanded=true]]:basis-full">
          {search}
        </div>
        {aside && <div className="shrink-0">{aside}</div>}
      </div>
    </div>
  );
}
