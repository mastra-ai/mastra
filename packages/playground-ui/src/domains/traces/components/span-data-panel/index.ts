import {
  SpanDataPanelCloseButton,
  SpanDataPanelDetails,
  SpanDataPanelHeader,
  SpanDataPanelIdentity,
  SpanDataPanelInput,
  SpanDataPanelNavigation,
  SpanDataPanelOutput,
  SpanDataPanelShowTraceButton,
} from './span-data-panel-parts';
import {
  SpanDataPanelError,
  SpanDataPanelNotFound,
  SpanDataPanelRoot,
  SpanDataPanelSkeleton,
} from './span-data-panel-root';
import { SpanDataPanelTab } from './span-data-panel-tab';

/**
 * One span, composed from parts: a header (identity and actions) and the tabs the host puts inside it, each a
 * `SpanDataPanel.Tab` whose label and icon follow from its `value`. Each part draws the record the root was
 * given; a tab left out is not offered. Until the record lands, `fallback` stands in for the tabs: a host
 * component that reads the same request and picks `SpanDataPanelSkeleton`, `SpanDataPanelError` or
 * `SpanDataPanelNotFound`.
 *
 * @example
 * <SpanDataPanel
 *   traceId={traceId}
 *   spanId={spanId}
 *   span={span}
 *   fallback={<SpanRecordState />}
 *   header={
 *     <SpanDataPanel.Header
 *       identity={<SpanDataPanel.Identity />}
 *       actions={<SpanDataPanel.CloseButton onClose={close} />}
 *     />
 *   }
 * >
 *   <SpanDataPanel.Tab value="details">
 *     <SpanDataPanel.Details />
 *   </SpanDataPanel.Tab>
 *   <SpanDataPanel.Tab value="input">
 *     <SpanDataPanel.Input registeredTools={tools} />
 *   </SpanDataPanel.Tab>
 *   <SpanDataPanel.Tab value="output">
 *     <SpanDataPanel.Output traceSpans={trace.spans} />
 *   </SpanDataPanel.Tab>
 *   <SpanDataPanel.Tab value="feedback" count={feedback.pagination.total}>
 *     <SpanFeedback />
 *   </SpanDataPanel.Tab>
 * </SpanDataPanel>
 */
export const SpanDataPanel = Object.assign(SpanDataPanelRoot, {
  Tab: SpanDataPanelTab,
  Header: SpanDataPanelHeader,
  Identity: SpanDataPanelIdentity,
  ShowTraceButton: SpanDataPanelShowTraceButton,
  Navigation: SpanDataPanelNavigation,
  CloseButton: SpanDataPanelCloseButton,
  Details: SpanDataPanelDetails,
  Input: SpanDataPanelInput,
  Output: SpanDataPanelOutput,
});

export { useSpanDataPanel } from './span-data-panel-context';
export type { PayloadView, SpanDataPanelContextValue } from './span-data-panel-context';
export { SpanDataPanelError, SpanDataPanelNotFound, SpanDataPanelSkeleton };
export type { SpanDataPanelErrorProps, SpanDataPanelProps } from './span-data-panel-root';
export type { SpanDataPanelTabProps } from './span-data-panel-tab';
export type {
  SpanDataPanelHeaderProps,
  SpanDataPanelInputProps,
  SpanDataPanelNavigationProps,
  SpanDataPanelOutputProps,
  SpanDataPanelShowTraceButtonProps,
} from './span-data-panel-parts';
export { getSpanTitle } from './span-data-panel-title';
