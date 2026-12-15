import type { DashboardWidget, DashboardWidgetView } from '@mastra/client-js';
import { useState } from 'react';
import type { DrilldownScope } from '../../metrics/drilldown';
import { ViewTabs } from '../components/view-tabs';
import { viewLabel } from '../lib/chrome';
import type { ViewHeading } from '../lib/chrome';
import { viewDrilldown, targetScope } from '../lib/definition';
import type { OnDashboardDrilldown } from '../lib/definition';
import type { DashboardExpand, ResolvedView } from '../widget-kind';

/**
 * The card heading for the open view: the widget's title, with several views as tabs under it
 * (`toolbar`). With somewhere to expand to, the title stays alone instead, and `ExpandAction` links there.
 */
export function viewTitle(
  widget: DashboardWidget,
  views: readonly DashboardWidgetView[],
  index: number,
  onChoose: (index: number) => void,
  expand?: DashboardExpand,
): ViewHeading {
  if (expand?.href(widget)) {
    // The card and its expand link need a name: a blank title falls back to the first view's label.
    return { title: widget.title?.trim() ? widget.title : viewLabel(views[0]?.label, 0) };
  }
  if (views.length < 2) return { title: widget.title ?? '' };
  return {
    title: widget.title ?? '',
    toolbar: <ViewTabs labels={views.map((v, i) => viewLabel(v.label, i))} index={index} onChoose={onChoose} />,
  };
}

/**
 * What a card with `heading` calls the open view: once tabs show, its tab's full label (`View n` when
 * unlabelled), not the short one the tab shows without the words every tab shares ("Agent latency",
 * not "Agent"), which only reads right beside the others; else the card's title, since a lone view's
 * label, or that of a card expanding elsewhere, isn't shown.
 */
export const viewName = (heading: ViewHeading, views: readonly DashboardWidgetView[], index: number) =>
  heading.toolbar ? viewLabel(views[index]?.label, index) : heading.title.trim();

export type Views<Options> = readonly [ResolvedView<Options>, ...ResolvedView<Options>[]];

/**
 * The open view of a widget, `wanted` when it has one (else the first), the card heading for it
 * (`title`, and with several views their tabs as `toolbar`, unless the widget has somewhere to
 * `expand` to) to spread into `ChartCard`, and the `name` the card shows it by; picking a view calls
 * `onChoose`.
 */
export function viewMenu<Options>(
  widget: DashboardWidget,
  views: Views<Options>,
  wanted: number,
  onChoose: (index: number) => void,
  expand?: DashboardExpand,
) {
  const index = views[wanted] ? wanted : 0;
  const heading = viewTitle(widget, views, index, onChoose, expand);
  return { view: views[index] ?? views[0], index, heading, name: viewName(heading, views, index) };
}

/** `viewMenu` with the open view held here: `defaultIndex` until one is picked. */
export function useViewMenu<Options>(
  widget: DashboardWidget,
  views: Views<Options>,
  defaultIndex = 0,
  expand?: DashboardExpand,
) {
  const [chosen, choose] = useState<number>();
  return viewMenu(widget, views, chosen ?? defaultIndex, choose, expand);
}

/** What clicking a bucket or row opens, with what was clicked; `undefined` when the view has no click target. */
export function useDrilldown(
  widget: DashboardWidget,
  view: DashboardWidgetView,
  onDrilldown: OnDashboardDrilldown | undefined,
) {
  const { click } = viewDrilldown(widget, view);
  if (!onDrilldown || !click) return undefined;
  return (clicked: DrilldownScope) => onDrilldown(click.page, { ...targetScope(click), ...clicked });
}

/** Whether the view has an action button to show (`DrilldownAction`). */
export const hasDrilldownAction = (
  widget: DashboardWidget,
  view: DashboardWidgetView,
  onDrilldown: OnDashboardDrilldown | undefined,
) => onDrilldown !== undefined && viewDrilldown(widget, view).action !== undefined;
