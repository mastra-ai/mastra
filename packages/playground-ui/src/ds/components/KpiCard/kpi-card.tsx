import type { ReactNode } from 'react';
import { Card } from '@/ds/components/Card';
import { Skeleton } from '@/ds/components/Skeleton';
import { statValueClassName } from '@/ds/components/Stat/stat-value-style';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

export type KpiCardProps = {
  label: string;
  /** A glyph at the end of the label row, e.g. `<IconCoins />`. */
  icon?: ReactNode;
  /** The figure. Without one (and not loading or failed), the card reads "No data yet". */
  value?: ReactNode;
  /** A value-sized skeleton in the value's place. The label and icon stay, so the card keeps its size. */
  isLoading?: boolean;
  /** The figure failed to load: `true` for "Couldn't load", or a message of its own. */
  error?: boolean | string;
  /** The host loads a newer figure over the one shown: it stays, dimmed, and the card is marked busy. */
  updating?: boolean;
  /** The change beside the value: a `KpiCardChange`. */
  change?: ReactNode;
  /** Before the value, e.g. a `StatusDot`. */
  indicator?: ReactNode;
  /** Short muted text after the value, e.g. when it was measured. */
  aside?: ReactNode;
  className?: string;
};

/**
 * One headline figure: a label with an optional icon, and the value with its change. Group them in
 * `MetricsCardGroup`. Every state (loading, no data, error) keeps the same height, so a row of cards
 * never shifts as their figures arrive.
 */
export function KpiCard({ label, icon, isLoading = false, updating = false, className, ...figure }: KpiCardProps) {
  return (
    <Card className={cn('grid grid-cols-1 gap-1 px-4 py-3', className)} aria-busy={isLoading || updating || undefined}>
      <span className="flex items-center justify-between gap-2">
        <Txt as="span" variant="subheading" tone="muted" className="min-w-0 truncate">
          {label}
        </Txt>
        {icon && (
          <span aria-hidden className="shrink-0 text-muted-foreground [&>svg]:size-icon-md">
            {icon}
          </span>
        )}
      </span>
      <div
        className={cn(
          'flex min-h-6 min-w-0 items-center gap-2 whitespace-nowrap transition-opacity duration-200',
          updating && 'opacity-50',
        )}
      >
        <KpiCardFigure isLoading={isLoading} {...figure} />
      </div>
    </Card>
  );
}

type KpiCardFigureProps = Pick<KpiCardProps, 'value' | 'isLoading' | 'error' | 'change' | 'indicator' | 'aside'>;

/** The value row's content in the card's state: a skeleton, the error, no data, or the figure. */
function KpiCardFigure({ value, isLoading, error, change, indicator, aside }: KpiCardFigureProps) {
  if (isLoading) return <Skeleton className="h-5 w-20" />;
  if (error) {
    return (
      <Txt as="span" variant="meta" className="text-destructive-foreground">
        {error === true ? "Couldn't load" : error}
      </Txt>
    );
  }
  if (value === undefined) {
    return (
      <Txt as="span" variant="meta" tone="faint">
        No data yet
      </Txt>
    );
  }
  return (
    <>
      {indicator}
      <strong className={cn(statValueClassName, '[text-box:trim-both_cap_alphabetic]')}>{value}</strong>
      {change}
      {aside && (
        <Txt as="span" variant="body-sm" tone="muted" className="min-w-0 truncate">
          {aside}
        </Txt>
      )}
    </>
  );
}
