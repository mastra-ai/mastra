import type { ExperimentResultsListItem } from './experiment-results-list-types';
import { Badge } from '@/ds/components/Badge';
import { Txt } from '@/ds/components/Txt';
import { IconGauge } from '@/ds/icons/central/IconGauge';
import { Icon } from '@/ds/icons/Icon';

/** The first of a result's inline scores, with how many more it has. */
export function ScoresSummary({ scores }: { scores: ExperimentResultsListItem['scores'] }) {
  const values = Array.isArray(scores)
    ? scores.map(s => s.score).filter((v): v is number => v != null)
    : Object.values(scores ?? {});
  const [first] = values;
  if (first === undefined) {
    return (
      <Txt variant="meta" tone="faint">
        —
      </Txt>
    );
  }
  return (
    <div className="flex items-center gap-1">
      <Icon size="xs" className="text-muted-foreground">
        <IconGauge />
      </Icon>
      <Txt variant="meta" tone="muted" font="mono">
        {first.toFixed(2)}
      </Txt>
      {values.length > 1 && <Badge>+{values.length - 1}</Badge>}
    </div>
  );
}
