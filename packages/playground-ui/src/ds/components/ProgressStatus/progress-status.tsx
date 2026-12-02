import { useEffect, useState } from 'react';
import type { ComponentProps } from 'react';

import { RollingText } from '@/ds/components/RollingText';
import { Spinner } from '@/ds/components/Spinner';
import { cn } from '@/lib/utils';

export interface ProgressStatusProps extends Omit<ComponentProps<'span'>, 'children'> {
  /**
   * What is happening, in a few words ("Creating storage…"). One rolls to the next whenever it changes, so a real step
   * can drive it. Several are shown one after another, every `intervalMs`, staying on the last.
   */
  messages: string | readonly string[];
  /** How long each of several messages stays up. */
  intervalMs?: number;
  /** Sweeps a shimmer over the text while true. */
  active?: boolean;
}

function useMessage(messages: readonly string[], intervalMs: number): string | undefined {
  const count = messages.length;
  const list = messages.join('\u0000');
  // Always the first message to start, so a server render and the client's first render agree. The index belongs to
  // the list it was counted on, so a new list reads as its first message until the next tick.
  const [shown, setShown] = useState({ list, index: 0 });
  const index = shown.list === list ? shown.index : 0;

  useEffect(() => {
    if (count < 2) return;
    const id = setInterval(
      () =>
        setShown(current => ({
          list,
          index: Math.min((current.list === list ? current.index : 0) + 1, count - 1),
        })),
      intervalMs,
    );
    return () => clearInterval(id);
  }, [list, count, intervalMs]);

  return messages[index];
}

/**
 * Stands where an action waits on a long setup (provisioning a database, creating storage), in place of a disabled
 * busy button: a compact, non-interactive pill the size of a button, with a spinner and a few words that roll from one
 * step to the next with a blur and shimmer while `active`. It is a polite live region, so each step is announced.
 */
export function ProgressStatus({
  messages,
  intervalMs = 3000,
  active = true,
  className,
  ...props
}: ProgressStatusProps) {
  const message = useMessage(typeof messages === 'string' ? [messages] : messages, intervalMs);
  if (message === undefined) return null;

  return (
    <span
      role="status"
      className={cn(
        'inline-flex h-control-md min-w-0 shrink-0 items-center gap-1.5 rounded-full bg-fill-subtle px-[.9em] text-label text-muted-foreground',
        className,
      )}
      {...props}
    >
      <Spinner size="sm" role="presentation" aria-hidden className="shrink-0 text-current" />
      <RollingText shimmer={active}>{message}</RollingText>
    </span>
  );
}
