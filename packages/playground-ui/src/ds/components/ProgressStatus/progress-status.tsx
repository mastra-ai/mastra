import { useEffect, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';

import { RollingText } from '@/ds/components/RollingText';
import { Spinner } from '@/ds/components/Spinner';
import { cn } from '@/lib/utils';

export type ProgressStatusOrder = 'sequence' | 'loop' | 'shuffle';
export type ProgressStatusAppearance = 'pill' | 'inline';

export interface ProgressStatusProps extends Omit<ComponentProps<'span'>, 'children'> {
  /**
   * What is happening. One sentence rolls to the next whenever it changes, so a real step can drive it.
   * Several are shown one after another, every `intervalMs`.
   */
  messages: string | readonly string[];
  /** How long each of several messages stays up. */
  intervalMs?: number;
  /**
   * `sequence` goes through the messages in order and stays on the last; `loop` goes through them in order and starts
   * over; `shuffle` starts on the first and then keeps picking another at random.
   */
  order?: ProgressStatusOrder;
  /** Shown before the text. Defaults to a small spinner; `false` leaves it out, e.g. when the page shows one already. */
  icon?: ReactNode | false;
  /** Sweeps a shimmer over the text while true. */
  active?: boolean;
  /**
   * `pill` is a compact, non-interactive pill the size of a button, for where an action waits (a setup screen).
   * `inline` takes the typography of where it is placed, for a status line, a card row or a description.
   */
  appearance?: ProgressStatusAppearance;
}

const appearanceClasses: Record<ProgressStatusAppearance, string> = {
  pill: 'h-control-md gap-1.5 rounded-full bg-fill-subtle px-[.9em] text-label text-muted-foreground',
  inline: 'gap-2',
};

const randomIndex = (count: number) => Math.floor(Math.random() * count);

function nextIndex(current: number, count: number, order: ProgressStatusOrder): number {
  // Skips ahead by 1 to count - 1, so the next pick is random but never the current message.
  if (order === 'shuffle') return (current + 1 + randomIndex(count - 1)) % count;
  if (order === 'loop') return (current + 1) % count;
  return Math.min(current + 1, count - 1);
}

function useMessage(messages: readonly string[], intervalMs: number, order: ProgressStatusOrder): string | undefined {
  const count = messages.length;
  const list = messages.join('\u0000');
  // Always the first message to start, so a server render and the client's first render agree. A different list
  // starts over from its first message.
  // The index belongs to the list it was counted on, so a new list reads as index 0 until the next tick.
  const [shown, setShown] = useState({ list, index: 0 });
  const index = shown.list === list ? shown.index : 0;

  useEffect(() => {
    if (count < 2) return;
    const id = setInterval(
      () =>
        setShown(current => ({
          list,
          index: nextIndex(current.list === list ? current.index : 0, count, order),
        })),
      intervalMs,
    );
    return () => clearInterval(id);
  }, [list, count, intervalMs, order]);

  return messages[index];
}

/**
 * Says what a long wait is doing (provisioning, deploying, running), in place of a disabled button or a bare
 * spinner. Its text rolls from one sentence to the next with a blur and shimmers while `active`. It is a polite live
 * region, so the sentence is announced as it changes.
 */
export function ProgressStatus({
  messages,
  intervalMs = 3000,
  order = 'sequence',
  icon,
  active = true,
  appearance = 'pill',
  className,
  ...props
}: ProgressStatusProps) {
  const message = useMessage(typeof messages === 'string' ? [messages] : messages, intervalMs, order);
  if (message === undefined) return null;

  return (
    <span
      role="status"
      className={cn('inline-flex min-w-0 items-center', appearanceClasses[appearance], className)}
      {...props}
    >
      {icon !== false && (
        <span aria-hidden className="flex shrink-0 items-center">
          {icon ?? <Spinner size="sm" role="presentation" className="text-current" />}
        </span>
      )}
      <RollingText shimmer={active}>{message}</RollingText>
    </span>
  );
}
