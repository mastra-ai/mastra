import type { ReactNode } from 'react';
import { streamedArgs } from '../services/streamed-args';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import { Txt } from '@/ds/components/Txt';
import { SlackIcon } from '@/ds/icons/SlackIcon';

export const REPLY_IN_THREAD_TOOL = 'reply_in_thread';

/** The model, then copy and time, around a finished post's "Sent to Slack". */
export interface ReplyFooter {
  model?: ReactNode;
  actions: ReactNode;
}

type ReplyStatus = 'running' | 'done' | 'error';

/**
 * The agent's `reply_in_thread` call drawn as the message it posted, the way
 * people in the Slack thread read it, instead of a JSON tool card.
 */
export function ChannelReplyMessage({
  text,
  status,
  footer,
}: {
  text: string;
  status: ReplyStatus;
  footer?: ReplyFooter;
}) {
  // Each post says where it went, so it stays apart from the agent's own text
  // in the same turn, which only the web UI sees.
  const label =
    status === 'running' ? 'Sending to Slack…' : status === 'error' ? 'Error sending to Slack' : 'Sent to Slack';
  return (
    <div role="group" aria-label="Reply in Slack thread" className="my-3">
      <MarkdownRenderer streaming={status === 'running'}>{text}</MarkdownRenderer>
      <div className="mt-1 flex flex-wrap items-center gap-2 text-muted-foreground">
        {footer?.model}
        <span role="status" className="flex items-center gap-1">
          <SlackIcon className="size-icon-xs" aria-hidden="true" />
          <Txt as="span" variant="meta" tone={status === 'error' ? 'destructive' : undefined}>
            {label}
          </Txt>
        </span>
        {footer?.actions}
      </div>
    </div>
  );
}

/** The reply's `text`: from the parsed args once the call is complete, else as far as its args have streamed in. */
// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function replyText(args: unknown, argsText: string | undefined): string | undefined {
  if (args && typeof args === 'object' && 'text' in args && typeof args.text === 'string') return args.text;
  return (argsText && streamedArgs(argsText).strings.text) || undefined;
}
