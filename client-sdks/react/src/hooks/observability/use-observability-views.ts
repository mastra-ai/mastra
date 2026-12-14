import { useSpanQueryAvailable } from '../capabilities/use-span-query-available';
import { useThreadQueryAvailable } from '../capabilities/use-thread-query-available';

/** An observability list a host can show: traces, spans or threads. */
export type ObservabilityView = 'traces' | 'spans' | 'threads';

export type UseObservabilityViewsArgs = {
  /** The view the host is showing. */
  current: ObservabilityView;
  /** Host switches: a spans or threads view is offered only when its flag is `true` and the server supports it. */
  features?: { spanQuery?: boolean; threadQuery?: boolean };
};

export type ObservabilityViewsState = {
  /** The views to offer, in order. Traces is always first. */
  views: ObservabilityView[];
  /** The store capabilities that decide the views are still loading. */
  isLoading: boolean;
  /** More than one view is available and the current one is among them. */
  showSwitch: boolean;
};

/**
 * The observability views a host can switch between, from the store's capabilities. Works outside any list
 * (e.g. in a layout shared by the traces, spans and threads pages): pass the result to `TracesSpansSwitch`.
 */
export function useObservabilityViews({ current, features }: UseObservabilityViewsArgs): ObservabilityViewsState {
  const spanQuery = useSpanQueryAvailable();
  const threadQuery = useThreadQueryAvailable();

  const views: ObservabilityView[] = ['traces'];
  if (spanQuery.enabled && features?.spanQuery === true) views.push('spans');
  if (threadQuery.enabled && features?.threadQuery === true) views.push('threads');

  const isLoading = spanQuery.isLoading || threadQuery.isLoading;
  const showSwitch = !isLoading && views.length > 1 && views.includes(current);

  return { views, isLoading, showSwitch };
}
