import type { DashboardQuery, DashboardWidget, DashboardWidgetView } from '@mastra/client-js';
import type { ComponentType, ReactNode } from 'react';
import type { z } from 'zod/v4';
import type { ChartCardProps } from '../metrics/components/chart-card';
import type { DashboardScope, OnDashboardDrilldown, OnDashboardRangeSelect } from './lib/definition';
import type { BlockedFields, WidgetGate } from './lib/gate';
import type { DashboardPageContext, DashboardRequest, DashboardResult } from './lib/requests';
import type { ValueRef } from './lib/values';
import type { MetricsCardDragHandleProps } from '@/ds/components/MetricsCard';
import type { MetricsTableSort } from '@/ds/components/MetricsTable';

/** A view whose options passed its kind's schema. */
export type ResolvedView<Options> = DashboardWidgetView & { options: Options };

export type WidgetKindProps<Options> = {
  widget: DashboardWidget;
  /** The views at the page's scope, options parsed. Never empty. */
  views: [ResolvedView<Options>, ...ResolvedView<Options>[]];
  scope: DashboardScope;
  onDrilldown?: OnDashboardDrilldown;
  /** Lets the user drag across a chart's buckets to pick a time span; see `StatelessWidgetProps['onRangeSelect']`. */
  onRangeSelect?: OnDashboardRangeSelect;
  /** Where a chart card expands to; see `DashboardExpand`. */
  expand?: DashboardExpand;
  /** A grip to drag the widget by, shown left of its title: the host is arranging the dashboard. */
  dragHandle?: MetricsCardDragHandleProps;
  /** Renames the widget from its title; see `StatelessWidgetProps['onTitleChange']`. */
  onTitleChange?: (title: string) => void;
  /**
   * The host's buttons, after the card's own (drilldown, alert): `MetricsCard.Action`s, each deciding
   * whether it waits for the card's hover (e.g. `onCardHover`) or stays in view.
   */
  actions?: ReactNode;
  /** The card's Create alert button, for the open view: the host can turn views into alerts. */
  alert?: DashboardAlert;
  /** Whether the widget's queries can run on the page, and their page context once they can. */
  gate: ShownGate;
  /** What figures are compared against, e.g. `vs previous 24h`. */
  comparisonLabel: string;
  /** Display name for a project id, when the page spans several projects. */
  projectLabel?: (projectId: string) => string;
  /**
   * The host's control beside each column header of a table, called with the column's id, e.g. a
   * widget editor's column settings in its preview. Return `undefined` to leave a column without one.
   * Each control needs an accessible name that names its column; see
   * `MetricsTableColumn.headerActions`. Other kinds ignore it.
   */
  columnActions?: (columnId: string) => ReactNode;
  /** What the user picked on the widget, held by the host. */
  state: WidgetState;
  /** Called with the whole next state when the user picks a view, sorts, or compares. */
  onStateChange: (next: WidgetState) => void;
  /** Answers to the kind's `discover` requests, in order. */
  discovered: (DashboardResult | undefined)[];
  /** Answers to the kind's `requests`, in order. */
  results: (DashboardResult | undefined)[];
  /** Asks the host to send the failed requests again. */
  onRetry: () => void;
  /** Shown in place of a failed request's error when the session expired (a 401), e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
};

/** What a card's Create alert button watches: its open view, with the page's filters applied. */
export type DashboardAlertTarget = {
  widget: DashboardWidget;
  view: DashboardWidgetView;
  /**
   * The view's queries with the page's filter bar ANDed in (`pageQuery`). They carry no time window:
   * the alert picks its own. As authored, so a scores query may lack `scorerId` (the card reads
   * every scorer); the host has to pick one or disable the button.
   */
  queries: DashboardQuery[];
  /**
   * Each distinct number the view shows, read straight from one query: a series, column or KPI, or,
   * for one combining several (a ratio, a sum), each part. Same order as the view's options.
   */
  sources: DashboardAlertSource[];
};

/** One number a view reads from one query, as a single alert could watch it. */
export type DashboardAlertSource = {
  /** The series, column or KPI it belongs to; a part of a combined value adds its query and ref. */
  label: string;
  /** The query, with the page's filters applied, as in `queries`. */
  query: DashboardQuery;
  /** Which of the query's numbers: a measure, a field, a percentile, or only some groups. */
  ref: DashboardAlertRef;
};

export type DashboardAlertRef = Omit<ValueRef, 'query'>;

/** Where the button opens the host's alert editor, or why the view can't become an alert. */
export type DashboardAlertAction = { href: string } | { disabled: string };

/**
 * How a host turns a card's open view into an alert. `action` returns one action for the whole card,
 * `undefined` for no button, or an array aligned with `target.sources`: one action per source
 * (`undefined` leaves it out). A card with several sources the host can alert on opens a menu of them.
 * Links render through `LinkComponent`.
 */
export type DashboardAlert = {
  action: (target: DashboardAlertTarget) => DashboardAlertAction | (DashboardAlertAction | undefined)[] | undefined;
  LinkComponent: NonNullable<ChartCardProps['LinkComponent']>;
};

/** A widget's gate when it shows: waiting on, or ready to send, its requests. */
export type ShownGate = Exclude<WidgetGate, { status: 'hidden' }>;

/**
 * What the user picked on a widget: the open view, and a table's sort and the value column its
 * % Change compares. Unset fields take the widget's defaults.
 */
export type WidgetState = { view?: number; sort?: MetricsTableSort; compared?: string };

/** What a kind plans its requests from, once its gate is ready. */
export type WidgetPlanContext<Options> = {
  widget: DashboardWidget;
  views: WidgetKindProps<Options>['views'];
  page: DashboardPageContext;
  blocked: BlockedFields;
  state: WidgetState;
};

/** A kind's requests, in the order its answers come back; `undefined` slots aren't sent. */
export type WidgetRequests = (DashboardRequest | undefined)[];

/**
 * Where a chart widget expands to (a host's query page), as the Gateway Overview's cards do: the card
 * gets an expand action linking there, and shows its first view under its title, without its view
 * tabs. `href` returns `undefined` for a widget with nowhere to go; that card keeps its tabs.
 */
export type DashboardExpand = {
  href: (widget: DashboardWidget) => string | undefined;
  LinkComponent: NonNullable<ChartCardProps['LinkComponent']>;
};

/**
 * One kind of widget, self-contained: the renderer only looks it up by name and checks each view's
 * options against `optionsSchema`. The host sends what `discover` then `requests` plan (with
 * `useDashboardResults` from `@mastra/react/hooks/dashboards`) and renders `component` with the
 * answers through `StatelessWidget`, from `DashboardRenderer`'s `renderWidget`. A kind planning
 * neither sends nothing; the host's own component for it loads what it needs.
 */
export type WidgetKind<Options = unknown> = {
  kind: string;
  /** Each view's `options`, parsed before the widget renders. */
  optionsSchema: z.ZodType<Options>;
  /** Further problems with a view, e.g. options naming a query the view doesn't have. */
  issues?: (view: ResolvedView<Options>) => string[];
  /**
   * Shows the widget even when a page filter can't apply to some of its queries: its views say so
   * on their own, checking `blocked` (a table's tabs).
   */
  partial?: boolean;
  /**
   * The queries the page's gates check, given what the user picked. Defaults to every view's, so
   * pick only the views the widget shows: a closed view's trace query mustn't hide an open metrics one.
   */
  gatedQueries?: (views: WidgetPlanContext<Options>['views'], state: WidgetState) => DashboardQuery[];
  /** Requests whose answers decide what `requests` asks (the scorers to chart, a table's opening tab). */
  discover?: (ctx: WidgetPlanContext<Options>) => WidgetRequests;
  /** The requests the widget renders from, given the answers to `discover`. */
  requests?: (ctx: WidgetPlanContext<Options>, discovered: (DashboardResult | undefined)[]) => WidgetRequests;
  component: ComponentType<WidgetKindProps<Options>>;
};

/** Keeps a kind's options type while it joins a list of kinds of different options. */
export const defineWidgetKind = <Options>(kind: WidgetKind<Options>): WidgetKind<Options> => kind;

/** A registry entry, whatever its options. */
export type AnyWidgetKind = WidgetKind<any>;
