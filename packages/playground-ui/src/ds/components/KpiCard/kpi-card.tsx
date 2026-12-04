import type { ReactNode } from 'react';
import { KpiCardChange } from './kpi-card-change';
import { Card } from '@/ds/components/Card';
import { Skeleton } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

export type KpiCardProps = {
  label: string;
  /** A glyph at the end of the label row, e.g. `<IconCoins />`. */
  icon?: ReactNode;
  /** The figure. `null` reads as "No data yet". Ignored while `isLoading` or on `error`. */
  value?: ReactNode;
  /** A value-sized skeleton in the value's place. The label and icon stay, so the card keeps its size. */
  isLoading?: boolean;
  /** The figure failed to load: `true` for "Couldn't load", or a message of its own. */
  error?: boolean | string;
  /** The host loads a newer figure over the one shown: it stays, dimmed, and the card is marked busy. */
  updating?: boolean;
  /** Change from the previous period, in percent, as a badge beside the value. */
  change?: number;
  lowerIsBetter?: boolean;
  /** The previous period's value, formatted. Shown in the change badge's tooltip. */
  previous?: string;
  /** Names the window the change compares against, e.g. "vs previous 7d". Shown in the change badge's tooltip. */
  comparison?: string;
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
export function KpiCard({
  label,
  icon,
  value,
  isLoading = false,
  error,
  updating = false,
  change,
  lowerIsBetter,
  previous,
  comparison,
  indicator,
  aside,
  className,
}: KpiCardProps) {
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
        {isLoading ? (
          <Skeleton className="h-6 w-20" />
        ) : error ? (
          <Txt as="span" variant="meta" className="text-destructive-foreground">
            {error === true ? "Couldn't load" : error}
          </Txt>
        ) : value === null ? (
          <Txt as="span" variant="meta" tone="faint">
            No data yet
          </Txt>
        ) : (
          <>
            {indicator}
            <strong className="text-title text-foreground [text-box:trim-both_cap_alphabetic]">{value}</strong>
            {change !== undefined && (
              <KpiCardChange
                changePct={change}
                comparison={comparison}
                previous={previous}
                lowerIsBetter={lowerIsBetter}
              />
            )}
            {aside && (
              <Txt as="span" variant="body-sm" tone="muted" className="min-w-0 truncate">
                {aside}
              </Txt>
            )}
          </>
        )}
      </div>
    </Card>
  );
}
