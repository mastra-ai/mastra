import { bucketPlan } from '../../../metrics/lib/metrics-buckets';
import { rowsOf } from '../../lib/answers';
import { buildRequest } from '../../lib/requests';
import type { DashboardPageContext, DashboardResult } from '../../lib/requests';
import type { TimeseriesOptions } from '../../lib/timeseries';
import type { ResolvedView, WidgetPlanContext, WidgetState } from '../../widget-kind';

const openView = (views: WidgetPlanContext<TimeseriesOptions>['views'], state: WidgetState) =>
  views[state.view ?? 0] ?? views[0];

/** Only the open view is gated: a closed view's trace query mustn't hold up a metrics one. */
export const timeseriesGatedQueries = (views: WidgetPlanContext<TimeseriesOptions>['views'], state: WidgetState) =>
  openView(views, state).queries;

/** A view's requests; totals span the whole window, so they ask for no buckets. */
function viewRequests(view: ResolvedView<TimeseriesOptions>, page: DashboardPageContext) {
  const { interval } = bucketPlan(page.window.start, page.window.end);
  const totals = new Set(view.options.totals ?? []);
  return view.queries.map(q =>
    buildRequest(q, page, { interval: q.id !== undefined && totals.has(q.id) ? undefined : interval }),
  );
}

/** The open view's requests. */
export function timeseriesRequests({ views, page, state }: WidgetPlanContext<TimeseriesOptions>) {
  return viewRequests(openView(views, state), page);
}

/**
 * The groups a trace or span read of `view` kept when its answer left some out, as the request sent
 * it (lowered to fit the server's row cap), else `undefined`.
 */
export function truncatedLimit(
  view: ResolvedView<TimeseriesOptions>,
  page: DashboardPageContext,
  results: readonly (DashboardResult | undefined)[],
): number | undefined {
  const i = results.findIndex(r => rowsOf(r?.data)?.truncated === true);
  if (i === -1) return undefined;
  const request = viewRequests(view, page)[i];
  if (!request || !('limit' in request.args)) return undefined;
  const { limit } = request.args;
  if (typeof limit !== 'number') return undefined;
  return limit;
}
