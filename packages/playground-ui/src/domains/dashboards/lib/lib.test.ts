import { MastraClient } from '@mastra/client-js';
import type { DashboardQuery } from '@mastra/client-js';
import { EntityType } from '@mastra/core/observability';
import {
  countTraceAggregateBuckets,
  TRACE_AGGREGATE_DEFAULT_LIMIT,
  TRACE_AGGREGATE_MAX_ROWS,
} from '@mastra/core/storage';
import type { TraceAggregateInterval } from '@mastra/core/storage';
import {
  ANNOTATION_AGGREGATE_MAX_LIMIT as CORE_ANNOTATION_AGGREGATE_MAX_LIMIT,
  dashboardQuerySchema,
} from '@mastra/core/storage/dashboards';
import { sendRequest } from '@mastra/react/hooks/dashboards';
import { describe, expect, it } from 'vitest';
import { kpisIssues } from '../kinds/kpis/options';
import type { KpisOptions } from '../kinds/kpis/options';
import { scoresIssues } from '../kinds/scores/options';
import type { ResolvedView } from '../widget-kind';
import { dashboardDefaults, inScope, targetScope, viewDrilldown } from './definition';
import { intersectFilters } from './filters';
import { ANNOTATION_AGGREGATE_MAX_LIMIT, buildPreviousRequest, buildRequest, pageQuery } from './requests';
import type { DashboardAnswer, DashboardPageContext, DashboardRequest, DashboardRequestOptions } from './requests';
import {
  buildTableRows,
  countRows,
  formatChange,
  formatValue,
  listedRows,
  openingView,
  parseColumns,
  previousTableValues,
  rowDrilldown,
  tableContent,
  tableIssues,
  valueChange,
} from './table';
import type { TableColumn, TableOptions, ValueColumn } from './table';
import { shapeTimeseries, timeseriesIssues } from './timeseries';
import type { TimeseriesOptions } from './timeseries';
import { answersById, evaluate, matchesGroups, unknownQueryIssues, valueExprSchema } from './values';
import type { ValueExpr, ValueRef } from './values';
import { server } from '@/test/msw-server';

const window = { start: new Date('2026-10-27T12:00:00Z'), end: new Date('2026-10-28T12:00:00Z') };
const page: DashboardPageContext = {
  window,
  filters: { timestamp: window, environment: 'production' },
  traceWhere: { op: 'eq', left: { path: 'environment' }, right: { literal: 'production' } },
};
type AnswerOf<M extends DashboardAnswer['method']> = Extract<DashboardAnswer, { method: M }>;
/** A span aggregate's answer with these rows. */
const spans = (rows: AnswerOf<'aggregateSpans'>['data']['rows'], truncated = false): DashboardAnswer => ({
  method: 'aggregateSpans',
  data: { rows, truncated },
});
/** A metrics breakdown's answer with these groups. */
const groups = (list: AnswerOf<'getMetricBreakdown'>['data']['groups']): DashboardAnswer => ({
  method: 'getMetricBreakdown',
  data: { groups: list },
});

/** `buildRequest` for a query it always builds a request for. */
const built = (query: DashboardQuery, options: DashboardRequestOptions) => {
  const request = buildRequest(query, page, options);
  if (!request) throw new Error('no request');
  return request;
};

describe('value expressions', () => {
  const values: Record<string, number | undefined> = { runs: 100, failed: 30, missing: undefined };
  const read = (ref: ValueRef) => values[ref.query];

  it('sums, subtracts and divides', () => {
    expect(evaluate({ sum: [{ query: 'runs' }, { query: 'failed' }] }, read)).toBe(130);
    expect(evaluate({ minus: [{ query: 'failed' }, { query: 'runs' }] }, read)).toBe(-70);
    expect(evaluate({ ratio: { of: { query: 'failed' }, over: { query: 'runs' } } }, read)).toBe(0.3);
  });

  it('is missing only when everything it reads is missing', () => {
    expect(evaluate({ query: 'missing' }, read)).toBeUndefined();
    expect(evaluate({ sum: [{ query: 'missing' }, { query: 'missing' }] }, read)).toBeUndefined();
    expect(evaluate({ sum: [{ query: 'missing' }, { query: 'failed' }] }, read)).toBe(30);
    expect(evaluate({ minus: [{ query: 'missing' }, { query: 'missing' }] }, read)).toBeUndefined();
  });

  it('gives a ratio no value when dividing by zero or nothing', () => {
    expect(evaluate({ ratio: { of: { query: 'failed' }, over: { query: 'missing' } } }, read)).toBeUndefined();
    expect(evaluate({ ratio: { of: { query: 'failed' }, over: { const: 0 } } }, read)).toBeUndefined();
  });

  it("states the cards' clamp and 0% rules explicitly", () => {
    const input: ValueExpr = { max: [{ minus: [{ query: 'failed' }, { query: 'runs' }] }, { const: 0 }] };
    expect(evaluate(input, read)).toBe(0);
    const rate: ValueExpr = {
      coalesce: [{ ratio: { of: { query: 'failed' }, over: { query: 'missing' } } }, { const: 0 }],
    };
    expect(evaluate(rate, read)).toBe(0);
    expect(evaluate({ coalesce: [{ query: 'missing' }, { query: 'failed' }] }, read)).toBe(30);
    expect(evaluate({ max: [{ query: 'missing' }] }, read)).toBeUndefined();
  });

  it('matches group keys exactly', () => {
    const failed = { query: 'runs', groups: ['error'] };
    const completed = { query: 'runs', notGroups: ['error'] };
    expect(matchesGroups(failed, 'error')).toBe(true);
    expect(matchesGroups(failed, 'Error')).toBe(false);
    expect(matchesGroups(failed, 'error-handler')).toBe(false);
    expect(matchesGroups(completed, 'ok')).toBe(true);
    expect(matchesGroups(completed, 'error')).toBe(false);
  });

  it('parses nested expressions and rejects unknown keys', () => {
    expect(valueExprSchema.safeParse({ sum: [{ minus: [{ query: 'runs' }, { query: 'failed' }] }] }).success).toBe(
      true,
    );
    expect(valueExprSchema.safeParse({ product: [{ query: 'runs' }] }).success).toBe(false);
    expect(valueExprSchema.safeParse({ query: 0 }).success).toBe(false);
    expect(unknownQueryIssues(['runs', 'other'], [{ id: 'runs' }, {}])).toEqual([
      "options: reads query 'other', which the view doesn't have",
    ]);
  });
});

describe('buildRequest', () => {
  it('ANDs the widget predicate before the page one, and sets the time range', () => {
    const query: DashboardQuery = {
      source: 'traceAggregate',
      where: { op: 'exists', path: 'threadId' },
      groupBy: ['threadId'],
      measures: ['count'],
    };
    const request = built(query, {});
    expect(request.method).toBe('aggregateTraces');
    expect(request.args).toMatchObject({
      where: { op: 'and', args: [{ op: 'exists', path: 'threadId' }, page.traceWhere] },
      timeRange: { from: window.start.toISOString(), to: window.end.toISOString() },
    });
  });

  it("ANDs metrics filters with the page's and compares an aggregate in the same request", () => {
    const query: DashboardQuery = {
      source: 'metrics',
      request: 'aggregate',
      name: ['mastra_agent_duration_ms'],
      aggregation: 'count',
      filters: { entityType: EntityType.AGENT, environment: 'production' },
      compare: 'previousWindow',
    };
    const request = built(query, {});
    expect(request.unsatisfiable).toBeUndefined();
    expect(request.args).toEqual({
      name: ['mastra_agent_duration_ms'],
      aggregation: 'count',
      filters: { environment: 'production', entityType: 'agent', timestamp: window },
      comparePeriod: 'previous_period',
    });
    expect(buildPreviousRequest(query, page, {})).toBeUndefined();
  });

  it('marks a request whose filters contradict the page as unsatisfiable, and answers it empty unsent', async () => {
    const query: DashboardQuery = {
      source: 'metrics',
      request: 'timeSeries',
      name: ['mastra_agent_duration_ms'],
      aggregation: 'count',
      filters: { environment: 'staging' },
    };
    const request = built(query, {});
    expect(request.unsatisfiable).toBe(true);
    const sent: string[] = [];
    server.events.on('request:start', ({ request: r }) => sent.push(r.url));
    const client = new MastraClient({ baseUrl: 'http://localhost:4111' });
    await expect(sendRequest(client, request)).resolves.toEqual({
      method: 'getMetricTimeSeries',
      data: { series: [] },
    });
    server.events.removeAllListeners();
    expect(sent).toEqual([]);
  });
  it('sends anything else over the previous window as a request of its own, last', () => {
    const query: DashboardQuery = {
      source: 'metrics',
      request: 'timeSeries',
      name: ['mastra_model_total_input_tokens'],
      aggregation: 'sum',
      compare: 'previousWindow',
    };
    const previous = buildPreviousRequest(query, page, { interval: '1h' });
    expect(previous?.args).toMatchObject({
      interval: '1h',
      filters: { timestamp: { start: new Date('2026-10-26T12:00:00Z'), end: window.start } },
    });
    expect(previous).not.toHaveProperty('priority');
  });

  it('sends a previous-window aggregate after everything else', () => {
    const query: DashboardQuery = { source: 'spanAggregate', measures: ['count'], compare: 'previousWindow' };
    const previous = buildPreviousRequest(query, page, {});
    expect(previous).toMatchObject({ priority: 2 });
    expect(previous?.args).toMatchObject({ timeRange: { to: window.start.toISOString() } });
  });

  describe('a bucketed trace or span series', () => {
    const week = { start: new Date('2026-10-21T12:00:00Z'), end: window.end };
    const weekPage: DashboardPageContext = { ...page, window: week, filters: { timestamp: week } };
    const twoWeeks = { start: new Date('2026-10-14T12:00:00Z'), end: window.end };
    const twoWeeksPage: DashboardPageContext = { ...page, window: twoWeeks, filters: { timestamp: twoWeeks } };
    const rowsOf = (request: DashboardRequest, over: { start: Date; end: Date }) => {
      const { limit, interval } = request.args as { limit?: number; interval?: TraceAggregateInterval };
      if (limit === undefined || interval === undefined) throw new Error('no limit or interval');
      return limit * countTraceAggregateBuckets(over.start.getTime(), over.end.getTime(), interval);
    };

    it.each(['traceAggregate', 'spanAggregate'] as const)(
      "%s: keeps an hourly week under the server's row cap",
      source => {
        const request = buildRequest({ source, measures: ['count'] }, weekPage, { interval: '1h' });
        if (!request) throw new Error('no request');
        expect(rowsOf(request, week)).toBeLessThanOrEqual(TRACE_AGGREGATE_MAX_ROWS);
      },
    );

    it.each(['traceAggregate', 'spanAggregate'] as const)(
      '%s: caps a query whose limit parsing filled in, as MCP tools write them',
      source => {
        const parsed = dashboardQuerySchema.parse({ source, groupBy: ['entityName'], measures: ['cost.sum'] });
        expect(parsed).toMatchObject({ limit: TRACE_AGGREGATE_DEFAULT_LIMIT });
        for (const [over, at] of [
          [week, weekPage],
          [twoWeeks, twoWeeksPage],
        ] as const) {
          const request = buildRequest(parsed, at, { interval: '1h' });
          if (!request) throw new Error('no request');
          expect(rowsOf(request, over)).toBeLessThanOrEqual(TRACE_AGGREGATE_MAX_ROWS);
        }
        expect(buildRequest(parsed, weekPage, { interval: '1h' })?.args).toMatchObject({ limit: 59 });
        expect(buildRequest(parsed, twoWeeksPage, { interval: '1h' })?.args).toMatchObject({ limit: 29 });
      },
    );

    it('keeps as many groups as the cap allows, the default where it fits', () => {
      const query: DashboardQuery = { source: 'spanAggregate', groupBy: ['entityName'], measures: ['count'] };
      expect(buildRequest(query, weekPage, { interval: '1h' })?.args).toMatchObject({ limit: 59 });
      expect(built(query, { interval: '1h' }).args).toMatchObject({ limit: TRACE_AGGREGATE_DEFAULT_LIMIT });
    });

    it('lowers a set limit over the cap, never raises one, and leaves an unbucketed query alone', () => {
      const own: DashboardQuery = { source: 'traceAggregate', measures: ['count'], interval: '1h' };
      expect(buildRequest(own, weekPage, {})?.args).toMatchObject({ limit: 59 });
      const over: DashboardQuery = { source: 'traceAggregate', measures: ['count'], limit: 500 };
      expect(buildRequest(over, weekPage, { interval: '1h' })?.args).toMatchObject({ limit: 59 });
      expect(built({ ...over, limit: 100 }, { interval: '1h' }).args).toMatchObject({ limit: 100 });
      const small: DashboardQuery = { source: 'traceAggregate', measures: ['count'], limit: 10 };
      expect(buildRequest(small, weekPage, { interval: '1h' })?.args).toMatchObject({ limit: 10 });
      const total: DashboardQuery = { source: 'traceAggregate', measures: ['count'] };
      expect(buildRequest(total, weekPage, {})?.args).not.toHaveProperty('limit');
      expect(buildRequest(over, weekPage, {})?.args).toMatchObject({ limit: 500 });
    });
  });
});

describe('an annotation aggregate', () => {
  const traceWhere = { op: 'exists', path: 'threadId' } as const;

  it("ANDs its trace predicate with the page's, and sets the time range", () => {
    const query: DashboardQuery = {
      source: 'annotationAggregate',
      traceWhere,
      groupBy: ['key'],
      measures: ['count', 'value.avg'],
      limit: 20,
    };
    const request = built(query, {});
    expect(request.method).toBe('aggregateAnnotations');
    expect(request.args).toEqual({
      timeRange: { from: window.start.toISOString(), to: window.end.toISOString() },
      groupBy: ['key'],
      measures: ['count', 'value.avg'],
      limit: 20,
      traceWhere: { op: 'and', args: [traceWhere, page.traceWhere] },
    });
    expect(pageQuery(query, page)).toEqual({
      ...query,
      traceWhere: { op: 'and', args: [traceWhere, page.traceWhere] },
    });
  });

  it("gives a query without a trace predicate the page's, and sends none on an unfiltered page", () => {
    const query: DashboardQuery = { source: 'annotationAggregate', measures: ['value.trueRate'] };
    expect(built(query, {}).args).toMatchObject({ traceWhere: page.traceWhere });
    const unfiltered = buildRequest(query, { window, filters: { timestamp: window } }, {});
    expect(unfiltered?.args).not.toHaveProperty('traceWhere');
  });

  it('asks for every row the server returns once bucketed, since its limit counts rows rather than groups', () => {
    const query: DashboardQuery = { source: 'annotationAggregate', groupBy: ['key'], measures: ['count'], limit: 10 };
    expect(built(query, { interval: '1h' }).args).toMatchObject({ interval: '1h', limit: 1000 });
    expect(built({ ...query, interval: '1d' }, {}).args).toMatchObject({ interval: '1d', limit: 1000 });
    expect(built(query, {}).args).toMatchObject({ limit: 10 });
  });

  it("keeps the bucketed row cap equal to core's annotation limit", () => {
    expect(ANNOTATION_AGGREGATE_MAX_LIMIT).toBe(CORE_ANNOTATION_AGGREGATE_MAX_LIMIT);
  });

  it('reads the previous window as a request of its own when compared', () => {
    const query: DashboardQuery = { source: 'annotationAggregate', measures: ['count'], compare: 'previousWindow' };
    const previous = buildPreviousRequest(query, page, {});
    expect(previous?.method).toBe('aggregateAnnotations');
    expect(previous?.args).toMatchObject({
      timeRange: { to: window.start.toISOString() },
    });
    expect(buildPreviousRequest({ ...query, compare: undefined }, page, {})).toBeUndefined();
  });
});

describe('pageQuery', () => {
  const spanWhere = { op: 'eq', left: { path: 'environment' }, right: { literal: 'production' } } as const;

  it("ANDs a trace query's predicate with the page's, as its request does", () => {
    const query: DashboardQuery = {
      source: 'traceAggregate',
      where: { op: 'exists', path: 'threadId' },
      groupBy: ['threadId'],
      measures: ['count'],
    };
    expect(pageQuery(query, page)).toEqual({ ...query, where: { op: 'and', args: [query.where, page.traceWhere] } });
  });

  it("gives a span query the page's predicate when it has none, and leaves one alone on an unfiltered page", () => {
    const query: DashboardQuery = { source: 'spanAggregate', measures: ['errorRate'] };
    expect(pageQuery(query, { ...page, spanWhere })).toEqual({ ...query, where: spanWhere });
    expect(pageQuery(query, { window, filters: { timestamp: window } })).toBe(query);
  });

  it("intersects metrics and scores filters with the page's, without the time window", () => {
    const metrics: DashboardQuery = {
      source: 'metrics',
      request: 'breakdown',
      name: ['mastra_agent_duration_ms'],
      aggregation: 'count',
      groupBy: ['entityName'],
      filters: { entityType: EntityType.AGENT },
    };
    expect(pageQuery(metrics, page)).toEqual({
      ...metrics,
      filters: { entityType: 'agent', environment: 'production' },
    });
    const scores: DashboardQuery = {
      source: 'scores',
      request: 'aggregate',
      scorerId: 'relevance',
      aggregation: 'avg',
    };
    expect(pageQuery(scores, page)).toEqual({ ...scores, filters: { environment: 'production' } });
  });

  it('drops an empty filters object rather than sending one', () => {
    const query: DashboardQuery = { source: 'metrics', request: 'aggregate', name: ['x'], aggregation: 'count' };
    expect(pageQuery(query, { window, filters: { timestamp: window } })).toEqual(query);
  });

  it('says a query whose filters contradict the page can match nothing', () => {
    const query: DashboardQuery = {
      source: 'metrics',
      request: 'aggregate',
      name: ['mastra_agent_duration_ms'],
      aggregation: 'count',
      filters: { environment: 'staging' },
    };
    expect(pageQuery(query, page)).toBe('unsatisfiable');
  });
});

/** Any filters object: these cases are about how fields combine, not which fields exist. */
type Filters = Record<string, unknown>;

describe('intersectFilters', () => {
  it('keeps fields set on one side and equal values set on both', () => {
    expect(intersectFilters<Filters>({ environment: 'prod' }, { entityType: 'agent', environment: 'prod' })).toEqual({
      environment: 'prod',
      entityType: 'agent',
    });
  });

  it('intersects lists of alternatives, and contradicts when nothing is shared', () => {
    expect(intersectFilters<Filters>({ name: ['a', 'b'] }, { name: ['b', 'c'] })).toEqual({ name: ['b'] });
    expect(intersectFilters<Filters>({ scorerId: 'a' }, { scorerId: ['a', 'b'] })).toEqual({ scorerId: ['a'] });
    expect(intersectFilters<Filters>({ name: ['a'] }, { name: ['c'] })).toBeUndefined();
  });

  it('requires every tag from both, since tags must all match', () => {
    expect(intersectFilters<Filters>({ tags: ['x'] }, { tags: ['y', 'x'] })).toEqual({ tags: ['x', 'y'] });
  });

  it('merges per-key maps, contradicting on a key set differently', () => {
    expect(intersectFilters<Filters>({ labels: { a: '1' } }, { labels: { b: '2' } })).toEqual({
      labels: { a: '1', b: '2' },
    });
    expect(intersectFilters<Filters>({ labels: { a: '1' } }, { labels: { a: '2' } })).toBeUndefined();
  });

  it('contradicts on different single values', () => {
    expect(intersectFilters<Filters>({ environment: 'prod' }, { environment: 'dev' })).toBeUndefined();
  });
});

describe('definition helpers', () => {
  it('hides what belongs to the other scope', () => {
    expect(inScope({}, 'org')).toBe(true);
    expect(inScope({ scope: 'org' }, 'project')).toBe(false);
  });

  it("lets a view's drilldown targets override the widget's", () => {
    const drilldown = viewDrilldown(
      {
        id: 'w',
        span: 6,
        kind: 'timeseries',
        views: [],
        drilldown: { action: { page: 'traces' }, click: { page: 'traces' } },
      },
      { queries: [], drilldown: { action: { page: 'logs' } } },
    );
    expect(drilldown).toEqual({ action: { page: 'logs' }, click: { page: 'traces' } });
  });

  it('turns single-value chips on scope fields into a drilldown scope', () => {
    expect(
      targetScope({
        page: 'logs',
        filters: [
          { fieldId: 'status', value: 'error' },
          { fieldId: 'tags', value: ['a'] },
          { id: 'g', logic: 'or', nodes: [] },
        ],
      }),
    ).toEqual({ status: 'error' });
  });

  it('reads defaults as a preset and top-level chips', () => {
    expect(
      dashboardDefaults({
        defaults: {
          datePreset: '7d',
          filters: [
            { fieldId: 'environment', value: 'production', operatorId: 'is' },
            { id: 'g', logic: 'and', nodes: [] },
          ],
        },
      }),
    ).toEqual({ preset: '7d', filterTokens: [{ fieldId: 'environment', value: 'production' }] });
    expect(dashboardDefaults({ defaults: { datePreset: 'yesterday' } })).toEqual({ filterTokens: [] });
  });
});

describe('table rows', () => {
  const options: TableOptions = {
    groupBy: ['projectId', 'entityName'],
    defaultSort: { column: 'count', direction: 'desc' },
    emptyMessage: 'None.',
  };
  const columns: TableColumn[] = [
    { id: 'name', label: 'Agent', options: { type: 'name' } },
    { id: 'project', label: 'Project', options: { type: 'dimension', dimension: 'projectId' } },
    {
      id: 'errorRate',
      label: 'Errors',
      options: { type: 'value', value: { query: 'figures', measure: 'errorRate' }, format: 'percent' },
    },
    {
      id: 'tokens',
      label: 'Tokens',
      options: {
        type: 'value',
        value: { query: 'usage', field: 'value' },
        format: 'count',
        missing: 0,
        additive: true,
      },
    },
    {
      id: 'cost',
      label: 'Cost',
      options: { type: 'value', value: { query: 'usage', field: 'estimatedCost' }, format: 'usd', additive: true },
    },
    {
      id: 'count',
      label: 'Traces',
      options: {
        type: 'value',
        value: { query: 'figures', measure: 'countDistinct.traceId' },
        format: 'count',
        missing: 0,
        additive: true,
      },
    },
  ];
  const queries: DashboardQuery[] = [
    { id: 'figures', source: 'spanAggregate', measures: ['count'] },
    {
      id: 'usage',
      source: 'metrics',
      request: 'breakdown',
      name: ['tokens'],
      aggregation: 'sum',
      groupBy: ['entityName'],
    },
  ];
  const valueColumn = (id: string): ValueColumn => {
    const column = columns.find(c => c.id === id);
    if (column?.options.type !== 'value') throw new Error(`no value column ${id}`);
    return { ...column, options: column.options };
  };
  const firstRow = (figures: DashboardAnswer) => {
    const [row] = buildTableRows(options, columns, queries, answers(figures, groups([])));
    if (!row) throw new Error('no row');
    return row;
  };
  const answers = (figures: DashboardAnswer, usage: DashboardAnswer) =>
    answersById([{ id: 'figures' }, { id: 'usage' }], [figures, usage]);
  const aggregate = spans([
    {
      dimensions: { projectId: 'p1', entityName: 'Code Agent' },
      measures: { 'countDistinct.traceId': 4, errorRate: 0.25 },
    },
  ]);
  const usage = groups([
    { dimensions: { projectId: 'p1', entityName: 'Code Agent' }, value: 1200, estimatedCost: 0.5, costUnit: 'usd' },
    { dimensions: { projectId: 'p2', entityName: 'Idle Agent' }, value: 50, estimatedCost: null, costUnit: null },
  ]);

  it('joins the queries value columns read on groupBy, in query order, keeping a group with only usage', () => {
    expect(buildTableRows(options, columns, queries, answers(aggregate, usage))).toEqual([
      {
        key: '["p1","Code Agent"]',
        dimensions: { projectId: 'p1', entityName: 'Code Agent' },
        name: 'Code Agent',
        values: { errorRate: 0.25, tokens: 1200, cost: 0.5, count: 4 },
        units: { cost: 'usd' },
        lookups: {},
      },
      {
        key: '["p2","Idle Agent"]',
        dimensions: { projectId: 'p2', entityName: 'Idle Agent' },
        name: 'Idle Agent',
        values: { errorRate: undefined, tokens: 50, cost: undefined, count: 0 },
        units: {},
        lookups: {},
      },
    ]);
  });

  it("keeps a dimension value containing '|' whole", () => {
    const piped = spans([
      { dimensions: { projectId: 'p1', entityName: 'a|b' }, measures: { 'countDistinct.traceId': 1 } },
    ]);
    const [row] = buildTableRows(options, columns, queries, answers(piped, groups([])));
    expect(row).toMatchObject({ dimensions: { projectId: 'p1' }, name: 'a|b' });
    const previous = previousTableValues(
      options,
      columns,
      queries,
      answers(
        spans([{ dimensions: { projectId: 'p|2', entityName: 'x' }, measures: { 'countDistinct.traceId': 2 } }]),
        groups([]),
      ),
    );
    expect(listedRows(options, columns, [], previous, false)).toMatchObject([
      { dimensions: { projectId: 'p|2' }, name: 'x', values: { count: 0 } },
    ]);
  });

  it('names resources through a lookup query that never makes rows', () => {
    const threads: TableOptions = { ...options, groupBy: ['threadId'] };
    const rows = buildTableRows(
      threads,
      [
        {
          id: 'count',
          label: 'Traces',
          options: { type: 'value', value: { query: 'figures', measure: 'count' }, format: 'count' },
        },
        {
          id: 'resource',
          label: 'Resource',
          options: { type: 'dimension', dimension: 'resourceId', query: 'usage', joinOn: 'threadId' },
        },
      ],
      queries,
      answers(
        spans([{ dimensions: { threadId: 't1' }, measures: { count: 3 } }]),
        spans([
          { dimensions: { resourceId: 'user-1', threadId: 't1' }, measures: { count: 3 } },
          { dimensions: { resourceId: 'user-2', threadId: 't2' }, measures: { count: 1 } },
        ]),
      ),
    );
    expect(rows.map(r => [r.name, r.lookups.resource])).toEqual([['t1', 'user-1']]);
  });

  it('adds a dropped group at zero when a total had a value before, unless turned off or cut short', () => {
    const previous = previousTableValues(
      options,
      columns,
      queries,
      answers(
        spans([{ dimensions: { projectId: 'p1', entityName: 'Retired' }, measures: { 'countDistinct.traceId': 0 } }]),
        groups([{ dimensions: { projectId: 'p1', entityName: 'Retired' }, value: 0, estimatedCost: 2 }]),
      ),
    );
    const built = buildTableRows(options, columns, queries, answers(aggregate, groups([])));
    const listed = listedRows(options, columns, built, previous, false);
    // Cost alone was above 0; it drops to 0, and a total without a value before shows its `missing`.
    expect(listed.map(r => [r.name, r.values])).toEqual([
      ['Code Agent', { errorRate: 0.25, tokens: 0, cost: undefined, count: 4 }],
      ['Retired', { errorRate: undefined, tokens: 0, cost: 0, count: 0 }],
    ]);
    expect(listedRows(options, columns, built, previous, true)).toHaveLength(1);
    expect(listedRows({ ...options, dropped: false }, columns, built, previous, false)).toHaveLength(1);
    expect(
      listedRows({ ...options, hideUnnamed: true }, columns, [{ ...firstRow(aggregate), name: '' }], undefined, false),
    ).toEqual([]);
  });

  it('lists rows with the cap the first truncated aggregate hit, and compares only once the previous window is in', () => {
    const capped: DashboardQuery[] = [{ ...queries[0], limit: 50 }, queries[1]];
    const truncated = spans(
      [{ dimensions: { projectId: 'p1', entityName: 'Code Agent' }, measures: { 'countDistinct.traceId': 4 } }],
      true,
    );
    const content = tableContent(options, columns, capped, [truncated, usage], undefined);
    expect(content.rows.map(r => r.name)).toEqual(['Code Agent', 'Idle Agent']);
    expect(content).toMatchObject({ truncated: true, limit: 50, before: undefined });

    const compared = tableContent(options, columns, queries, [aggregate, usage], [aggregate, groups([])]);
    expect(compared).toMatchObject({ truncated: false, limit: undefined });
    expect(compared.before?.get('["p1","Code Agent"]')).toMatchObject({ count: 4 });
  });

  it('counts the groups above zero in a column once its request answers', () => {
    const [figures] = queries;
    const count = valueColumn('count');
    const zero = spans([
      { dimensions: { projectId: 'p2', entityName: 'Idle' }, measures: { 'countDistinct.traceId': 0 } },
    ]);
    expect(countRows(options, count, [figures], [undefined])).toBe('loading');
    expect(countRows(options, count, [figures], [aggregate])).toBe(1);
    expect(countRows(options, count, [figures], [zero])).toBe(0);
  });

  it('counts a column that reads several queries only once every one answers', () => {
    const ratio: ValueColumn = {
      id: 'tokensPerTrace',
      label: 'Tokens per trace',
      options: {
        type: 'value',
        value: {
          ratio: {
            of: { query: 'usage', field: 'value' },
            over: { query: 'figures', measure: 'countDistinct.traceId' },
          },
        },
        format: 'count',
      },
    };
    expect(countRows(options, ratio, queries, [aggregate, undefined])).toBe('loading');
    expect(countRows(options, ratio, queries, [aggregate, usage])).toBe(1);
  });

  it('compares totals as New and percents in points', () => {
    const count = valueColumn('count');
    const errors = valueColumn('errorRate');
    expect(formatChange(valueChange(count, 5, undefined), count)).toBe('New');
    expect(formatChange(valueChange(count, 0, 4), count)).toBe('−100.0%');
    expect(formatChange(valueChange(errors, 0.3, undefined), errors)).toBe('—');
    expect(formatChange(valueChange(errors, 0.3, 0.1), errors)).toBe('+20.0 pt');
    expect(formatChange(valueChange(errors, 0.1, 0.1), errors)).toBe('0 pt');
  });

  it('shows a score column with two decimals', () => {
    const count = valueColumn('count');
    const score: ValueColumn = { ...count, options: { ...count.options, format: 'score' } };
    expect(parseColumns([score])).toEqual({ columns: [score], issues: [] });
    expect(formatValue(score, 0.853, undefined)).toBe('0.85');
    expect(formatValue(score, 1, undefined)).toBe('1.00');
  });

  it('drills into a row by its dimensions, an entity as a span filter', () => {
    const row = firstRow(aggregate);
    const fields = { projectId: 'projectId', entityName: 'entityName' } as const;
    expect(rowDrilldown({ ...options, rowDrilldown: { fields, spanTypes: ['agent_run'] } }, row)).toEqual({
      projectId: 'p1',
      span: { spanTypes: ['agent_run'], entityName: 'Code Agent' },
    });
    const unnamed = { ...row, name: '', dimensions: { projectId: 'p1', entityName: '' } };
    expect(rowDrilldown({ ...options, rowDrilldown: { fields } }, unnamed)).toEqual({ projectId: 'p1' });
    expect(rowDrilldown({ ...options, rowDrilldown: { fields, keepEmpty: true } }, unnamed)).toEqual({
      projectId: 'p1',
      entityName: '',
    });
  });

  it('checks column options, widths and what columns name', () => {
    expect(
      parseColumns([
        { id: 'name', options: { type: 'name', width: 'minmax(12rem, 3fr)' } },
        { id: 'a', options: { type: 'name', width: 'calc(100% - 1px)' } },
      ]).issues,
    ).toEqual(['columns.1.options.width: Expected auto, max-content, Nrem, Nfr or minmax(a, b) of those']);
    expect(
      tableIssues(
        [
          { id: 'name', options: { type: 'name' } },
          { id: 'resource', options: { type: 'dimension', dimension: 'resourceId', query: 'lookup' } },
          { id: 'cost', options: { type: 'value', value: { query: 'missing' }, format: 'usd', unpricedWhen: 'name' } },
        ],
        options,
        queries,
      ),
    ).toEqual([
      "options.defaultSort: no column 'count'",
      "columns: 'resource' needs both 'query' and 'joinOn', or neither",
      "columns: 'resource' reads 'resourceId', which rows aren't keyed on",
      "columns: 'cost' is unpriced by 'name', which isn't a value column",
      "columns: reads query 'lookup', which the view doesn't have",
      "columns: reads query 'missing', which the view doesn't have",
    ]);
  });
});

describe('openingView', () => {
  const view = (openWhen?: TableOptions['openWhen']): { options: TableOptions } => ({
    options: {
      groupBy: ['entityName'],
      defaultSort: { column: 'count', direction: 'desc' },
      emptyMessage: 'Nothing here.',
      openWhen,
    },
  });
  const views = [view({ minRows: 2 }), view(), view()];

  it('opens on the first view when none has openWhen', () => {
    expect(openingView([view(), view()], 5)).toBe(0);
  });

  it.each([
    ['opens on the openWhen view while its rows load', 'loading', 0],
    ['opens on the openWhen view once it has minRows rows', 2, 0],
    ['passes over the openWhen view with fewer than minRows rows', 1, 1],
    ["passes over the openWhen view when it can't count its rows", 'uncountable', 1],
  ] as const)('%s', (_title, input, expected) => {
    expect(openingView(views, input)).toBe(expected);
  });

  it('opens on the first view when a passed-over openWhen view is last', () => {
    expect(openingView([view(), view({ minRows: 2 })], 0)).toBe(0);
  });
});

describe('shapeTimeseries', () => {
  const runs: DashboardQuery = {
    id: 'runs',
    source: 'metrics',
    request: 'timeSeries',
    name: ['mastra_agent_duration_ms'],
    aggregation: 'count',
    groupBy: ['entityName'],
  };
  const options = (value: ValueExpr): TimeseriesOptions => ({
    chart: 'line',
    format: 'count',
    buckets: 'api',
    series: [{ dataKey: 'runs', label: 'Runs', color: 'green', value }],
  });
  const at = '2026-10-28T09:00:00Z';

  describe('when a ref with no group matches several series on API buckets', () => {
    it('adds them up in each bucket, as chart buckets do', () => {
      const answer: DashboardAnswer = {
        method: 'getMetricTimeSeries',
        data: {
          series: [
            { name: 'alpha', points: [{ timestamp: at, value: 3 }] },
            { name: 'beta', points: [{ timestamp: at, value: 4 }] },
          ],
        },
      };
      const shaped = shapeTimeseries({
        options: options({ query: 'runs' }),
        responses: new Map([['runs', answer]]),
        queries: [runs],
        window,
      });
      expect(shaped.data.find(b => b.ts === new Date(at).getTime())?.runs).toBe(7);
      // A bucket no series answers stays unset rather than zero.
      expect(shaped.data.filter(b => b.runs !== undefined)).toHaveLength(1);
    });
  });

  describe('when a ref reads some groups of a grouped span aggregate', () => {
    const grouped = (groupBy: string[]): DashboardQuery => ({
      id: 'runs',
      source: 'spanAggregate',
      measures: ['count'],
      groupBy,
    });
    const shape = (ref: Omit<ValueRef, 'query'>, query: DashboardQuery, answer: DashboardAnswer) =>
      shapeTimeseries({
        options: options({ query: 'runs', measure: 'count', ...ref }),
        responses: new Map([['runs', answer]]),
        queries: [query],
        window,
      });
    const bucketOf = (shaped: ReturnType<typeof shapeTimeseries>) =>
      shaped.data.find(b => b.ts === new Date(at).getTime())?.runs;
    const byAgent = spans([
      { bucket: at, dimensions: { entityName: 'support' }, measures: { count: 3 } },
      { bucket: at, dimensions: { entityName: 'billing' }, measures: { count: 4 } },
      { bucket: at, dimensions: { entityName: null }, measures: { count: 5 } },
    ]);

    it('adds up only the groups it picks, or every group but those it leaves out', () => {
      const query = grouped(['entityName']);
      expect(bucketOf(shape({ groups: ['support'] }, query, byAgent))).toBe(3);
      expect(bucketOf(shape({ groups: ['support', 'billing'] }, query, byAgent))).toBe(7);
      expect(bucketOf(shape({ notGroups: ['support'] }, query, byAgent))).toBe(9);
      expect(bucketOf(shape({}, query, byAgent))).toBe(12);
    });

    it('names a group without a value as the empty string', () => {
      expect(bucketOf(shape({ groups: [''] }, grouped(['entityName']), byAgent))).toBe(5);
    });

    it("names a group by its values in the query's groupBy order, joined as metrics series are", () => {
      const answer = spans([
        { bucket: at, dimensions: { model: 'gpt-4o', entityName: 'support' }, measures: { count: 3 } },
        { bucket: at, dimensions: { model: 'gpt-4o', entityName: 'billing' }, measures: { count: 4 } },
      ]);
      expect(bucketOf(shape({ groups: ['support|gpt-4o'] }, grouped(['entityName', 'model']), answer))).toBe(3);
    });

    it('totals only its groups over a range sent without buckets', () => {
      const answer = spans([
        { dimensions: { entityName: 'support' }, measures: { count: 3 } },
        { dimensions: { entityName: 'billing' }, measures: { count: 4 } },
      ]);
      const shaped = shapeTimeseries({
        options: {
          ...options({ query: 'runs', measure: 'count', groups: ['support'] }),
          totals: ['runs'],
          total: { value: { query: 'runs', measure: 'count', groups: ['support'] } },
        },
        responses: new Map([['runs', answer]]),
        queries: [grouped(['entityName'])],
        window,
      });
      expect(shaped.total).toBe(3);
    });
  });

  describe('when a span aggregate has buckets nothing happened in', () => {
    const latency: DashboardQuery = { id: 'latency', source: 'spanAggregate', measures: ['count', 'duration.p95'] };
    const answer = spans([{ bucket: at, measures: { count: 3, 'duration.p95': 800 } }]);
    const shape = (measure: string) =>
      shapeTimeseries({
        options: {
          chart: 'line',
          format: 'count',
          series: [{ dataKey: 'v', label: 'V', value: { query: 'latency', measure } }],
        },
        responses: new Map([['latency', answer]]),
        queries: [latency],
        window,
      });

    it('counts them as 0 for a count or sum', () => {
      const shaped = shape('count');
      expect(shaped.data.find(b => b.ts === new Date(at).getTime())?.v).toBe(3);
      expect(shaped.data.every(b => b.v !== undefined)).toBe(true);
      expect(shaped.data.filter(b => b.v === 0)).toHaveLength(shaped.data.length - 1);
    });

    it('leaves them out for a percentile, as the line has no value to draw there', () => {
      const shaped = shape('duration.p95');
      expect(shaped.data.find(b => b.ts === new Date(at).getTime())?.v).toBe(800);
      expect(shaped.data.filter(b => b.v !== undefined)).toHaveLength(1);
    });
  });
});

describe('timeseriesIssues', () => {
  const options = (value: ValueExpr): TimeseriesOptions => ({
    chart: 'line',
    format: 'duration',
    buckets: 'api',
    series: [{ dataKey: 'latency', label: 'Latency', color: 'green', value }],
  });
  const latency: DashboardQuery = {
    id: 'latency',
    source: 'metrics',
    request: 'percentiles',
    name: 'mastra_agent_duration_ms',
    percentiles: [0.5, 0.95],
  };

  it('reports a ref that reads several percentiles without picking one', () => {
    expect(timeseriesIssues(options({ query: 'latency' }), [latency])).toEqual([
      "a value reading query 'latency' must pick one of its percentiles",
    ]);
  });

  it('takes a ref that picks one of the percentiles', () => {
    expect(timeseriesIssues(options({ query: 'latency', percentile: 0.95 }), [latency])).toEqual([]);
  });

  it("reports a bucketed query that sets its own interval, since the chart's grid follows the page's range", () => {
    expect(timeseriesIssues(options({ query: 'latency', percentile: 0.5 }), [{ ...latency, interval: '1d' }])).toEqual([
      "query 'latency' sets its own interval; the chart's buckets follow the page's range",
    ]);
  });

  it('takes an interval on a query sent over the whole range', () => {
    const totals: TimeseriesOptions = { ...options({ query: 'latency', percentile: 0.5 }), totals: ['latency'] };
    expect(timeseriesIssues(totals, [{ ...latency, interval: '1d' }])).toEqual([]);
  });

  it("reports a ref that picks a percentile its query doesn't ask for, which no series would match", () => {
    expect(timeseriesIssues(options({ query: 'latency', percentile: 0.75 }), [latency])).toEqual([
      "a value reading query 'latency' picks percentile 0.75, which the query doesn't ask for",
    ]);
  });

  describe('when a grouped query reads a series per group', () => {
    const grouped = (aggregation: 'avg' | 'count'): DashboardQuery => ({
      id: 'duration',
      source: 'metrics',
      request: 'timeSeries',
      name: ['mastra_agent_duration_ms'],
      aggregation,
      groupBy: ['entityName'],
    });

    it("reports a ref reading every group of an average, since averages don't add up", () => {
      expect(timeseriesIssues(options({ query: 'duration' }), [grouped('avg')])).toEqual([
        "a value reading query 'duration' must pick one group, since its groups' values can't be added up",
      ]);
      expect(timeseriesIssues(options({ query: 'duration', notGroups: ['idle'] }), [grouped('avg')])).toHaveLength(1);
    });

    it('takes a ref picking one group of an average, or every group of a count', () => {
      expect(timeseriesIssues(options({ query: 'duration', groups: ['support'] }), [grouped('avg')])).toEqual([]);
      expect(timeseriesIssues(options({ query: 'duration' }), [grouped('count')])).toEqual([]);
    });
  });

  describe.each(['traceAggregate', 'spanAggregate'] as const)('when a grouped %s reads every group', source => {
    const grouped = (measures: string[], groupBy = ['entityName']): DashboardQuery => ({
      id: 'duration',
      source,
      measures,
      groupBy,
    });

    it.each(['duration.p95', 'duration.avg', 'tokens.total.avg', 'errorRate', 'countDistinct.traceId'])(
      "reports %s, since its groups' values don't add up",
      measure => {
        expect(timeseriesIssues(options({ query: 'duration', measure }), [grouped([measure])])).toEqual([
          "a value reading query 'duration' must pick one group, since its groups' values can't be added up",
        ]);
      },
    );

    it.each(['count', 'errorCount', 'cost.sum', 'timeToFirstToken.count'])('takes %s, which adds up', measure => {
      expect(timeseriesIssues(options({ query: 'duration', measure }), [grouped([measure])])).toEqual([]);
    });

    it('takes one group of a percentile, or a percentile of an ungrouped query', () => {
      const p95 = { query: 'duration', measure: 'duration.p95' };
      expect(timeseriesIssues(options({ ...p95, groups: ['support'] }), [grouped(['duration.p95'])])).toEqual([]);
      expect(timeseriesIssues(options(p95), [grouped(['duration.p95'], [])])).toEqual([]);
    });
  });
});

describe('kpisIssues', () => {
  const kpi = (queries: DashboardQuery[]): ResolvedView<KpisOptions> => ({
    queries,
    options: { items: [{ label: 'Runs', icon: 'bot', format: 'count', value: { query: 'runs' }, detail: 'runs' }] },
  });

  it('reports a KPI reading a query that is not an aggregate', () => {
    const series: DashboardQuery = {
      id: 'runs',
      source: 'metrics',
      request: 'timeSeries',
      name: ['mastra_agent_duration_ms'],
      aggregation: 'count',
    };
    expect(kpisIssues(kpi([series]))).toEqual(["KPI 'Runs' reads query 'runs', which is not an aggregate"]);
  });

  it('takes a KPI reading one measure of an ungrouped trace aggregate, and reports one that groups or names none', () => {
    const traces: DashboardQuery = { id: 'runs', source: 'traceAggregate', measures: ['duration.p95'] };
    const read = (query: DashboardQuery, measure?: string): ResolvedView<KpisOptions> => ({
      queries: [query],
      options: { items: [{ label: 'Runs', format: 'duration', value: { query: 'runs', measure } }] },
    });
    expect(kpisIssues(read(traces, 'duration.p95'))).toEqual([]);
    expect(kpisIssues(read({ ...traces, groupBy: ['entityName'] }, 'duration.p95'))).toEqual([
      "KPI 'Runs' reads query 'runs', which groups or buckets its rows; a KPI shows one figure",
    ]);
    expect(kpisIssues(read(traces, 'count'))).toEqual([
      "KPI 'Runs' reads query 'runs' without naming one of its measures",
    ]);
  });

  it('takes a KPI reading a metrics aggregate', () => {
    const aggregate: DashboardQuery = {
      id: 'runs',
      source: 'metrics',
      request: 'aggregate',
      name: ['mastra_agent_duration_ms'],
      aggregation: 'count',
    };
    expect(kpisIssues(kpi([aggregate]))).toEqual([]);
  });

  it('reports a KPI reading a scores aggregate that names no scorer, since nothing would be sent', () => {
    const scores: DashboardQuery = { id: 'runs', source: 'scores', request: 'aggregate', aggregation: 'avg' };
    expect(kpisIssues(kpi([scores]))).toEqual(["KPI 'Runs' reads scores query 'runs', which must name a scorer"]);
    expect(kpisIssues(kpi([{ ...scores, scorerId: 'relevance' }]))).toEqual([]);
  });
});

describe('scoresIssues', () => {
  const scores = (averageScorer?: string, seriesScorer?: string) =>
    scoresIssues({
      queries: [
        { id: 'average', source: 'scores', request: 'aggregate', aggregation: 'avg', scorerId: averageScorer },
        { id: 'series', source: 'scores', request: 'timeSeries', aggregation: 'avg', scorerId: seriesScorer },
      ],
      options: { average: 'average', series: 'series' },
    });

  it('takes queries naming the same scorer, or leaving one or both out', () => {
    expect(scores('relevance', 'relevance')).toEqual([]);
    expect(scores('relevance', undefined)).toEqual([]);
    expect(scores(undefined, undefined)).toEqual([]);
  });

  it('reports an average and a series naming different scorers', () => {
    expect(scores('relevance', 'toxicity')).toEqual([
      "options.average names scorer 'relevance' but options.series names 'toxicity'; they must match",
    ]);
  });
});
