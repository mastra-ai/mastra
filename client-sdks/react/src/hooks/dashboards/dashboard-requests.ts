import type {
  AggregateAnnotationsArgs,
  AggregateSpansArgs,
  AggregateTracesArgs,
  MastraClient,
} from '@mastra/client-js';
import type { AggregatePriority } from '../metrics/request-limiter';

type Args<M extends keyof MastraClient> = MastraClient[M] extends (args: infer A, ...rest: never[]) => unknown
  ? A
  : never;

type Call =
  | { method: 'aggregateTraces'; args: AggregateTracesArgs; priority?: AggregatePriority }
  | { method: 'aggregateSpans'; args: AggregateSpansArgs; priority?: AggregatePriority }
  | { method: 'aggregateAnnotations'; args: AggregateAnnotationsArgs; priority?: AggregatePriority }
  | { method: 'getMetricAggregate'; args: Args<'getMetricAggregate'> }
  | { method: 'getMetricBreakdown'; args: Args<'getMetricBreakdown'> }
  | { method: 'getMetricTimeSeries'; args: Args<'getMetricTimeSeries'> }
  | { method: 'getMetricPercentiles'; args: Args<'getMetricPercentiles'> }
  | { method: 'getScoreAggregate'; args: Args<'getScoreAggregate'> }
  | { method: 'getScoreBreakdown'; args: Args<'getScoreBreakdown'> }
  | { method: 'getScoreTimeSeries'; args: Args<'getScoreTimeSeries'> }
  | { method: 'getScorePercentiles'; args: Args<'getScorePercentiles'> }
  | { method: 'listScores'; args: Args<'listScores'> };

/** One call a dashboard query makes, with the args it sends. */
export type DashboardRequest = Call & {
  /** Its filters contradict the page's, so nothing can match: it isn't sent and answers empty. */
  unsatisfiable?: true;
};

export type DashboardRequestMethod = DashboardRequest['method'];

type Answers = { [M in DashboardRequestMethod]: Awaited<ReturnType<MastraClient[M]>> };

/** A request's answer, tagged with the method that produced it so a widget narrows it by `method`. */
export type DashboardAnswer = {
  [M in DashboardRequestMethod]: { method: M; data: Answers[M] };
}[DashboardRequestMethod];

/**
 * Where a request's answer stands, as plain data: what a widget renders from, whoever fetched it.
 * `isLoading` has no answer yet; `isRefetching` has one and is fetching it again.
 */
export type DashboardResult = {
  data?: DashboardAnswer;
  isLoading: boolean;
  isRefetching: boolean;
  isError: boolean;
  error?: unknown;
};

/** What an unsatisfiable request answers: nothing matched. */
export function emptyAnswer(method: DashboardRequestMethod): DashboardAnswer {
  switch (method) {
    case 'aggregateTraces':
    case 'aggregateSpans':
    case 'aggregateAnnotations':
      return { method, data: { rows: [], truncated: false } };
    case 'getMetricAggregate':
    case 'getScoreAggregate':
      return { method, data: { value: null } };
    case 'getMetricBreakdown':
    case 'getScoreBreakdown':
      return { method, data: { groups: [] } };
    case 'getMetricTimeSeries':
    case 'getMetricPercentiles':
    case 'getScoreTimeSeries':
    case 'getScorePercentiles':
      return { method, data: { series: [] } };
    case 'listScores':
      return { method, data: { scores: [], pagination: { total: 0, page: 0, perPage: 0, hasMore: false } } };
  }
}

/** Runs a request on the client; an unsatisfiable one answers empty without a call. */
export async function sendRequest(client: MastraClient, request: DashboardRequest): Promise<DashboardAnswer> {
  if (request.unsatisfiable) return emptyAnswer(request.method);
  switch (request.method) {
    case 'aggregateTraces':
      return { method: request.method, data: await client.aggregateTraces(request.args) };
    case 'aggregateSpans':
      return { method: request.method, data: await client.aggregateSpans(request.args) };
    case 'aggregateAnnotations':
      return { method: request.method, data: await client.aggregateAnnotations(request.args) };
    case 'getMetricAggregate':
      return { method: request.method, data: await client.getMetricAggregate(request.args) };
    case 'getMetricBreakdown':
      return { method: request.method, data: await client.getMetricBreakdown(request.args) };
    case 'getMetricTimeSeries':
      return { method: request.method, data: await client.getMetricTimeSeries(request.args) };
    case 'getMetricPercentiles':
      return { method: request.method, data: await client.getMetricPercentiles(request.args) };
    case 'getScoreAggregate':
      return { method: request.method, data: await client.getScoreAggregate(request.args) };
    case 'getScoreBreakdown':
      return { method: request.method, data: await client.getScoreBreakdown(request.args) };
    case 'getScoreTimeSeries':
      return { method: request.method, data: await client.getScoreTimeSeries(request.args) };
    case 'getScorePercentiles':
      return { method: request.method, data: await client.getScorePercentiles(request.args) };
    case 'listScores':
      return { method: request.method, data: await client.listScores(request.args) };
  }
}

/**
 * The React Query key. Answers are cached tagged with their method, so they live under the dashboards'
 * own keys rather than `useTraceAggregate`'s, whose entries hold the bare response.
 */
export function requestKey(request: DashboardRequest): readonly unknown[] {
  if (request.unsatisfiable) return ['dashboards', 'unsatisfiable', request.method];
  return ['dashboards', request.method, request.args];
}
