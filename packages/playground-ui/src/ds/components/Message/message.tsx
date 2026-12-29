import type { ComponentProps, ReactNode } from 'react';
import { Txt } from '@/ds/components/Txt';
import { messageSurfaceStyle } from '@/ds/primitives/message-surface';
import { cn } from '@/lib/utils';

export interface MessageProps extends ComponentProps<'div'> {
  from: 'user' | 'assistant';
  avatar?: ReactNode;
  footer?: ReactNode;
  /** Sent files, displayed above and outside the text bubble. */
  attachments?: ReactNode;
  pending?: boolean;
  /** No outer margin, for a message placed by its list's gap. By default a message spaces itself in a flowing
   * transcript: 12px above and below a user message and an assistant's prose, 12px below a message with a footer. */
  flush?: boolean;
}

export function Message({
  from,
  avatar,
  footer,
  attachments,
  pending,
  flush = false,
  children,
  className,
  ...props
}: MessageProps) {
  const isUser = from === 'user';

  return (
    <div
      {...props}
      data-slot="message"
      data-from={from}
      data-message-pending={pending || undefined}
      className={cn(
        'group/message max-w-full min-w-0',
        isUser && 'ml-auto flex w-fit max-w-[70%] items-start gap-2',
        !flush && isUser && 'my-3',
        !flush && !isUser && footer && 'mb-3',
        className,
      )}
    >
      {avatar}
      <div className={cn('min-w-0', isUser && 'flex flex-col items-end')}>
        {attachments && (
          <div data-slot="message-attachments" className="mb-2 max-w-full min-w-0">
            {attachments}
          </div>
        )}
        {children !== undefined && children !== null && children !== false && (
          <div
            data-slot="message-content"
            className={cn(
              'max-w-full min-w-0 text-body-sm break-words',
              isUser && cn(messageSurfaceStyle, 'px-4 py-2'),
              // The user bubble sizes to its content and is already capped, so a code block may
              // report its longest line; contained, it reports no width and collapses to the prose.
              isUser && '[&_[data-slot=code-block]]:[contain:none]',
              isUser && pending && 'border border-dashed border-border',
              // The one place that sets text apart from what surrounds it: a tool row, a card, another text.
              // A part that draws nothing, blank text included, leaves an empty box: it is no neighbour and takes no room.
              !isUser &&
                (flush
                  ? '[&>.mastra-markdown:not(:empty):has(~:not(:empty))]:mb-3 [&>:not(:empty)~.mastra-markdown:not(:empty)]:mt-3'
                  : '[&>:where(.mastra-markdown:not(:empty))]:my-3'),
              !isUser && footer && '[&>:last-child]:mb-0',
            )}
          >
            {children}
          </div>
        )}
        {footer && <div className={cn('mt-1 max-w-full', isUser && 'flex flex-col items-end text-end')}>{footer}</div>}
      </div>
    </div>
  );
}

/**
 * Stacks messages that space themselves (see `Message`'s margins) and drops that margin at its two edges, so
 * the room around the group is its container's alone. Between two messages, both margins count.
 */
export function MessageGroup({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-group"
      {...props}
      className={cn(
        'flex flex-col [&>[data-slot=message]:first-child]:mt-0 [&>[data-slot=message]:last-child]:mb-0',
        // An assistant's margin sits on its prose.
        '[&>[data-slot=message]:first-child_[data-slot=message-content]>.mastra-markdown:first-child]:mt-0',
        '[&>[data-slot=message]:last-child_[data-slot=message-content]>.mastra-markdown:last-child]:mb-0',
        className,
      )}
    />
  );
}

export interface MessageActionsProps extends ComponentProps<'div'> {
  visibility?: 'hover' | 'always';
}

export function MessageActions({ visibility = 'hover', children, className, ...props }: MessageActionsProps) {
  return (
    <div
      {...props}
      data-slot="message-actions"
      className={cn(
        'flex flex-wrap items-center gap-1 group-data-[from=user]/message:flex-row-reverse',
        'motion-safe:transition-opacity [&_button]:pointer-coarse:min-h-11 [&_button]:pointer-coarse:min-w-11',
        visibility === 'hover' &&
          'group-focus-within/message:opacity-100 group-hover/message:opacity-100 pointer-fine:opacity-0',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function MessageMetadata({ className, ...props }: ComponentProps<'span'>) {
  return (
    <Txt
      {...props}
      as="span"
      variant="caption"
      tone="muted"
      className={cn('inline-flex items-center gap-1', className)}
    />
  );
}
