import type { DashboardDefinition, DashboardWidget } from '@mastra/client-js';
import {
  DASHBOARD_WIDGET_SPANS,
  dashboardDefinitionEnvelopeSchema,
  migrateDashboardDefinition,
} from '@mastra/core/storage/dashboards';
import type { ReactNode } from 'react';
import { useMetrics } from '../../metrics/hooks/use-metrics';
import { BUILT_IN_WIDGET_KINDS } from '../kinds';
import type { DashboardScope, OnDashboardDrilldown } from '../lib/definition';
import { describeIssue, prepareWidget } from '../lib/prepare-widget';
import type { PreparedWidget, StoredWidget } from '../lib/prepare-widget';
import type { AnyWidgetKind, DashboardAlert, DashboardExpand } from '../widget-kind';
import { DashboardGrid, DashboardGridCell, DashboardGridRow } from './dashboard-grid';
import type { DashboardSpan } from './dashboard-grid';
import type { StatelessWidgetProps } from './stateless-widget';
import { WidgetError } from './widget-error';
import { ErrorBoundary } from '@/ds/components/ErrorBoundary';
import { MetricsCard } from '@/ds/components/MetricsCard';
import type { MetricsCardDragHandleProps } from '@/ds/components/MetricsCard';

/**
 * What the host's widget gets for each cell: everything `StatelessWidget` takes but what the host
 * holds and loads, i.e. the page `env`, the user's picks (`state`) and the answers to its requests.
 */
export type DashboardWidgetSlotProps = Omit<
  StatelessWidgetProps,
  'env' | 'state' | 'onStateChange' | 'discovered' | 'results' | 'onRetry'
>;

export type DashboardRendererProps = {
  definition: DashboardDefinition;
  /**
   * Draws one widget that parsed and shows at the page's scope. The host holds the widget's picks,
   * plans its requests with `planWidget`, sends them (`useDashboardResults` from
   * `@mastra/react/hooks/dashboards`), and renders `StatelessWidget` with the answers.
   */
  renderWidget: (widget: DashboardWidgetSlotProps) => ReactNode;
  /** Which widgets, views and columns show: `org` spans several projects, `project` is one. */
  scope: DashboardScope;
  /** Opens a drilldown; each host routes to its own Traces or Logs page. */
  onDrilldown?: OnDashboardDrilldown;
  /** Where chart cards expand to, e.g. the host's query page; see `DashboardExpand`. */
  expand?: DashboardExpand;
  /** Kinds beyond the built-in ones; a kind of the same name replaces the built-in. */
  kinds?: AnyWidgetKind[];
  /**
   * The grip each widget is dragged by, by widget id, e.g. from a layout editor; shown left of the
   * widget's title. No grips without it.
   */
  dragHandle?: (widgetId: string) => MetricsCardDragHandleProps | undefined;
  /**
   * Turns a card's open view into an alert: each card shows a Create alert button, linking where
   * `alert.action` says, or disabled with its reason. No buttons without it. Cards with a drag
   * handle (a layout being edited) show none, and neither do error cards: their widget or query
   * failed, so there is nothing checked to alert on.
   */
  alert?: DashboardAlert;
  /**
   * The host's buttons on each widget's card, after the card's own: `MetricsCard.Action`s, each
   * deciding whether it waits for the card's hover (e.g. `onCardHover`) or stays in view.
   * Called with the widget as it renders, so only for widgets that parsed; a parsed widget that later
   * throws keeps them on its error card. No host buttons without it.
   */
  widgetActions?: (widget: DashboardWidget) => ReactNode;
  className?: string;
};

/** Whether a stored widget's `span` is one the grid lays out. */
const isDashboardSpan = (span: unknown): span is DashboardSpan => DASHBOARD_WIDGET_SPANS.some(s => s === span);
type ShownCell = { widget: StoredWidget; prepared: Exclude<PreparedWidget, { ok: 'hidden' }> };
const isShown = (cell: { widget: StoredWidget; prepared: PreparedWidget }): cell is ShownCell =>
  cell.prepared.ok !== 'hidden';

const spanOf = (widget: StoredWidget) => (isDashboardSpan(widget.span) ? widget.span : 12);

/**
 * Lays a dashboard definition out on a 12-column grid inside the page's `MetricsProvider`, which
 * owns the range and filters. Each widget is checked on its own and drawn by the host's
 * `renderWidget`: one that fails to parse, query or render shows its own error, and the rest of the
 * dashboard still renders.
 */
export function DashboardRenderer({
  definition,
  renderWidget,
  scope,
  onDrilldown,
  expand,
  kinds = [],
  dragHandle,
  widgetActions,
  alert,
  className,
}: DashboardRendererProps) {
  // A widget that threw renders again once the page's range or filters change, or the widget does.
  const { datePreset, customRange, filterTokens } = useMetrics();
  const pageKey = JSON.stringify([datePreset, customRange, filterTokens]);
  const registry = new Map([...BUILT_IN_WIDGET_KINDS, ...kinds].map(k => [k.kind, k]));

  const envelope = dashboardDefinitionEnvelopeSchema.safeParse(definition);
  if (!envelope.success) {
    return <MetricsCard.Error message={`This dashboard can't be shown. ${describeIssue(envelope.error.issues[0])}`} />;
  }
  // Each widget is parsed on its own below, so one that doesn't fit the current version shows its own error.
  const { rows } = migrateDashboardDefinition(envelope.data);

  // A row whose widgets are all hidden on this page isn't drawn, so it leaves no gap in the grid.
  const shown = rows
    .map((row, rowIndex) => ({
      rowIndex,
      widgets: row.widgets
        .map(widget => ({ widget, prepared: prepareWidget(widget, registry, scope) }))
        .filter(isShown),
    }))
    .filter(row => row.widgets.length > 0);

  return (
    <DashboardGrid className={className}>
      {shown.map(({ rowIndex, widgets }) => (
        <DashboardGridRow key={rowIndex}>
          {widgets.map(({ widget, prepared }) => {
            // Unparsed, the title may be anything; the error card shows it only when it's text.
            const heading = { id: widget.id, title: typeof widget.title === 'string' ? widget.title : undefined };
            const handle = dragHandle?.(widget.id);
            const actions = prepared.ok ? widgetActions?.(prepared.widget) : undefined;
            return (
              <DashboardGridCell key={widget.id} id={widget.id} span={spanOf(widget)}>
                <ErrorBoundary
                  resetKeys={[pageKey, JSON.stringify(widget)]}
                  variant="inline"
                  fallback={({ error }) => (
                    <WidgetError widget={heading} message={error.message} dragHandle={handle} actions={actions} />
                  )}
                >
                  {prepared.ok ? (
                    renderWidget({
                      prepared,
                      scope,
                      onDrilldown,
                      expand,
                      dragHandle: handle,
                      actions,
                      alert: handle ? undefined : alert,
                    })
                  ) : (
                    <WidgetError widget={heading} message={prepared.message} dragHandle={handle} />
                  )}
                </ErrorBoundary>
              </DashboardGridCell>
            );
          })}
        </DashboardGridRow>
      ))}
    </DashboardGrid>
  );
}
