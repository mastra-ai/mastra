import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { updatingFade, useCardUpdating } from './card-updating-context';
import { MetricsKpiCard } from '@/ds/components/MetricsKpiCard';
import { cn } from '@/lib/utils';

export type KpiCardProps = {
  label: string;
  icon?: LucideIcon;
  value: string;
  /** Change from the previous period, in percent. Omitted when there is nothing to compare. */
  change?: number;
  lowerIsBetter?: boolean;
  detail?: ReactNode;
  /** The previous period's value, formatted. Shown only beside a `change`. */
  previous?: string;
  /** Names the window the change compares against, e.g. "vs previous 7d". */
  comparison?: string;
};

/**
 * One headline number, with its change and the previous value. Group them in `MetricsCardGroup`.
 * While the host loads the number, it renders `KpiCardSkeleton`; on failure, `KpiCardError`; while it
 * loads a newer number over the one shown, it wraps the card in `CardUpdating`.
 */
export function KpiCard({ label, icon, value, change, lowerIsBetter, detail, previous, comparison }: KpiCardProps) {
  const updating = useCardUpdating();
  const fade = updatingFade(updating);
  return (
    <MetricsKpiCard busy={updating}>
      <KpiLabel label={label} icon={icon} />
      <MetricsKpiCard.ValueRow className={cn('mt-1', fade)}>
        <MetricsKpiCard.Value>{value}</MetricsKpiCard.Value>
        {change !== undefined && (
          <MetricsKpiCard.Change
            changePct={change}
            comparison={comparison}
            lowerIsBetter={lowerIsBetter}
            prevValue={previous}
          />
        )}
      </MetricsKpiCard.ValueRow>
      <MetricsKpiCard.Footer
        detail={detail}
        // Without a change there is nothing to compare: a lone "vs 0" would read as data.
        prevValue={change === undefined ? undefined : previous}
        className={fade}
      />
    </MetricsKpiCard>
  );
}

export type KpiCardStateProps = Pick<KpiCardProps, 'label' | 'icon'>;

/** A `KpiCard` while the host loads its number: skeletons in the value's and the footer's place. */
export function KpiCardSkeleton({ label, icon }: KpiCardStateProps) {
  const fade = updatingFade(useCardUpdating());
  return (
    <MetricsKpiCard busy>
      <KpiLabel label={label} icon={icon} />
      <MetricsKpiCard.ValueRow className={cn('mt-1', fade)} isLoading />
      <MetricsKpiCard.Footer detail={undefined} isLoading className={fade} />
    </MetricsKpiCard>
  );
}

/** A `KpiCard` whose number failed to load: a dash and an error note. */
export function KpiCardError({ label, icon }: KpiCardStateProps) {
  return (
    <MetricsKpiCard>
      <KpiLabel label={label} icon={icon} />
      <MetricsKpiCard.ValueRow className="mt-1">
        <MetricsKpiCard.Value>—</MetricsKpiCard.Value>
      </MetricsKpiCard.ValueRow>
      <MetricsKpiCard.Footer detail={<span className="text-destructive-foreground">Couldn't load</span>} />
    </MetricsKpiCard>
  );
}

function KpiLabel({ label, icon: Icon }: KpiCardStateProps) {
  return <MetricsKpiCard.Label icon={Icon && <Icon />}>{label}</MetricsKpiCard.Label>;
}
