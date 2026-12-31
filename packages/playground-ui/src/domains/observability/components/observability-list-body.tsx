import type { ReactNode } from 'react';

export type ObservabilityListBodyProps = {
  /** Controls above the list (filters, columns…). */
  toolbar?: ReactNode;
  /** A fixed-height (`shrink-0`) chart between the toolbar and the list. Hidden while `fallback` shows. */
  chart?: ReactNode;
  /**
   * Stands in for the list and hides the chart: the host's error part when the list failed to load, or
   * the full-page empty state when it holds nothing.
   */
  fallback?: ReactNode;
  children: ReactNode;
};

/** The body of an observability list page: a toolbar and an optional chart above the list, or the fallback in its place. */
export function ObservabilityListBody({ toolbar, chart, fallback, children }: ObservabilityListBodyProps) {
  const body = fallback ? <div className="flex h-full items-center justify-center">{fallback}</div> : children;
  const shownChart = fallback ? null : chart;

  if (!toolbar && !shownChart) return body;

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      {toolbar}
      {shownChart}
      <div className="min-h-0 flex-1">{body}</div>
    </div>
  );
}
