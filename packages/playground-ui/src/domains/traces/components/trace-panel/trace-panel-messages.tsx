import type { ReactNode } from 'react';
import { TraceMessagesError } from '../trace-messages-error';
import type { TraceMessagesErrorProps } from '../trace-messages-error';
import { TraceMessagesSkeleton } from '../trace-messages-skeleton';
import { TraceThreadItemView } from '../trace-thread-item-view';
import type { TraceThreadItemViewProps } from '../trace-thread-item-view';
import { useTracePanel } from './trace-panel-context';
import { Button } from '@/ds/components/Button';
import { IconChatBubbles } from '@/ds/icons/central/IconChatBubbles';
import { cn } from '@/utils/cn';

export interface TracePanelMessagesProps extends TraceThreadItemViewProps {
  /** Centred above the first message, e.g. `TracePanel.OpenFullThreadButton`. */
  leading?: ReactNode;
}

/**
 * The Messages tab: the trace as the agent turn it recorded, rebuilt from the full spans it is given
 * (`getTrace`). Highlighting a message's spans switches the main column back to the spans to show them.
 */
export function TracePanelMessages({ className, leading, onHighlightSpans, ...props }: TracePanelMessagesProps) {
  const { setMainView } = useTracePanel();
  return (
    <div data-testid="messages-panel" className={cn('flex h-full min-h-0 flex-col', className)}>
      {leading && <div className="flex justify-center px-4 pt-4">{leading}</div>}
      <TraceThreadItemView
        {...props}
        onHighlightSpans={
          onHighlightSpans &&
          (spanIds => {
            setMainView('spans');
            onHighlightSpans(spanIds);
          })
        }
      />
    </div>
  );
}

/** The Messages tab while the host loads the trace's spans: render it in the main column's `messages` slot. */
export function TracePanelMessagesSkeleton() {
  return (
    <div data-testid="messages-panel" className="flex h-full min-h-0 flex-col">
      <TraceMessagesSkeleton />
    </div>
  );
}

export type TracePanelMessagesErrorProps = TraceMessagesErrorProps;

/** The Messages tab when the trace's spans failed to load. */
export function TracePanelMessagesError(props: TracePanelMessagesErrorProps) {
  return (
    <div data-testid="messages-panel" className="flex h-full min-h-0 flex-col">
      <TraceMessagesError {...props} />
    </div>
  );
}

export interface TracePanelOpenFullThreadButtonProps {
  /** Opens the trace's whole thread; the host renders it (e.g. in a stacked `TraceThreadPanel`). */
  onClick: () => void;
}

/** "Open full thread", a quiet link to the rest of the thread: put it in `TracePanel.Messages`' `leading` slot. */
export function TracePanelOpenFullThreadButton({ onClick }: TracePanelOpenFullThreadButtonProps) {
  return (
    <Button icon={<IconChatBubbles />} variant="ghost" size="sm" onClick={onClick}>
      Open full thread
    </Button>
  );
}
