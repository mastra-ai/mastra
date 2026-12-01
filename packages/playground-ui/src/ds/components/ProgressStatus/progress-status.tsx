import { useEffect, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';

import { RollingText } from '@/ds/components/RollingText';
import { Spinner } from '@/ds/components/Spinner';
import { cn } from '@/lib/utils';

export type ProgressStatusOrder = 'sequence' | 'shuffle';

export interface ProgressStatusProps extends Omit<ComponentProps<'span'>, 'children'> {
  /**
   * What is happening. One sentence rolls to the next whenever it changes, so a real step can drive it.
   * Several are shown one after another, every `intervalMs`.
   */
  messages: string | readonly string[];
  /** How long each of several messages stays up. */
  intervalMs?: number;
  /** `sequence` goes through the messages in order and stays on the last; `shuffle` starts on the first and then keeps
   * picking another at random. */
  order?: ProgressStatusOrder;
  /** Shown before the text. Defaults to a small spinner; `false` leaves it out, e.g. when the page shows one already. */
  icon?: ReactNode | false;
  /** Sweeps a shimmer over the text while true. */
  active?: boolean;
}

const randomIndex = (count: number) => Math.floor(Math.random() * count);

function nextIndex(current: number, count: number, order: ProgressStatusOrder): number {
  // A list that shrank leaves the index past its end; the message on screen is the last one.
  const shown = Math.min(current, count - 1);
  // Skips ahead by 1 to count - 1, so the next pick is random but never the current message.
  if (order === 'shuffle') return (shown + 1 + randomIndex(count - 1)) % count;
  return Math.min(shown + 1, count - 1);
}

function useMessage(messages: readonly string[], intervalMs: number, order: ProgressStatusOrder): string | undefined {
  const count = messages.length;
  // Always the first message to start, so a server render and the client's first render agree.
  const [index, setIndex] = useState(0);

  useEffect(() => {
    if (count < 2) return;
    const id = setInterval(() => setIndex(current => nextIndex(current, count, order)), intervalMs);
    return () => clearInterval(id);
  }, [count, intervalMs, order]);

  return count ? messages[Math.min(index, count - 1)] : undefined;
}

/**
 * Says what a long wait is doing (provisioning, deploying, running), in place of a disabled button or a bare
 * spinner. Its text rolls from one sentence to the next with a blur and shimmers while `active`. It takes the
 * typography of where it is placed, and is a polite live region so the sentence is announced as it changes.
 */
export function ProgressStatus({
  messages,
  intervalMs = 3000,
  order = 'sequence',
  icon,
  active = true,
  className,
  ...props
}: ProgressStatusProps) {
  const message = useMessage(typeof messages === 'string' ? [messages] : messages, intervalMs, order);
  if (message === undefined) return null;

  return (
    <span role="status" className={cn('inline-flex min-w-0 items-center gap-2', className)} {...props}>
      {icon !== false && (
        <span aria-hidden className="flex shrink-0 items-center">
          {icon ?? <Spinner size="sm" role="presentation" className="text-current" />}
        </span>
      )}
      <RollingText shimmer={active}>{message}</RollingText>
    </span>
  );
}
