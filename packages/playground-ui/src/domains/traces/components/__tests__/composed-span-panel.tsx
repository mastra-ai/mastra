import type { ReactNode } from 'react';
import { SpanDataPanel } from '../span-data-panel';
import type { SpanDataPanelInputProps, SpanDataPanelOutputProps, SpanDataPanelProps } from '../span-data-panel';

export type ComposedSpanPanelProps = Omit<SpanDataPanelProps, 'header' | 'children'> &
  SpanDataPanelInputProps &
  SpanDataPanelOutputProps & {
    /** The header's actions, e.g. `SpanDataPanel.CloseButton`. */
    actions?: ReactNode;
    /** The Feedback tab's content; no Feedback tab without it. */
    feedback?: ReactNode;
    feedbackCount?: ReactNode;
  };

/** The span panel as a host composes it: its name and actions, then Details, Input, Output and, when given, Feedback. */
export function ComposedSpanPanel({
  registeredTools,
  traceSpans,
  mcpAppTools,
  renderToolCall,
  actions,
  feedback,
  feedbackCount,
  ...root
}: ComposedSpanPanelProps) {
  return (
    <SpanDataPanel {...root} header={<SpanDataPanel.Header identity={<SpanDataPanel.Identity />} actions={actions} />}>
      <SpanDataPanel.Tab value="details">
        <SpanDataPanel.Details />
      </SpanDataPanel.Tab>
      <SpanDataPanel.Tab value="input">
        <SpanDataPanel.Input registeredTools={registeredTools} />
      </SpanDataPanel.Tab>
      <SpanDataPanel.Tab value="output">
        <SpanDataPanel.Output traceSpans={traceSpans} mcpAppTools={mcpAppTools} renderToolCall={renderToolCall} />
      </SpanDataPanel.Tab>
      {feedback && (
        <SpanDataPanel.Tab value="feedback" count={feedbackCount}>
          {feedback}
        </SpanDataPanel.Tab>
      )}
    </SpanDataPanel>
  );
}
