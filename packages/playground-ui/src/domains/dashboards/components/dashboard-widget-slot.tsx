import type { ReactNode } from 'react';
import type { StatelessWidgetProps } from './stateless-widget';

/**
 * What the host's widget gets for each cell: everything `StatelessWidget` takes but what the host
 * holds and loads, i.e. the page `env`, the user's picks (`state`), the answers to its requests and how
 * an expired session reads.
 */
export type DashboardWidgetSlotProps = Omit<
  StatelessWidgetProps,
  'env' | 'state' | 'onStateChange' | 'discovered' | 'results' | 'onRetry' | 'sessionExpired'
>;

export type DashboardWidgetSlotRenderProps = DashboardWidgetSlotProps & {
  renderWidget: (widget: DashboardWidgetSlotProps) => ReactNode;
};

/**
 * Draws one cell with the host's `renderWidget`. It calls it while rendering beneath the cell's error
 * boundary, so a host that throws for one widget shows that widget's error and the rest still render.
 */
export function DashboardWidgetSlot({ renderWidget, ...widget }: DashboardWidgetSlotRenderProps) {
  return renderWidget(widget);
}
