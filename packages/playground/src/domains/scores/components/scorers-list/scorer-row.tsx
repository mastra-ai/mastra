import type { GetScorerResponse } from '@mastra/client-js';
import { Badge } from '@mastra/playground-ui/components/Badge';
import { DataList } from '@mastra/playground-ui/components/DataList';
import type { useDataListKeyboard } from '@mastra/playground-ui/components/DataList';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';

export type ScorersListItem = GetScorerResponse & { id: string };

export interface ScorerRowProps {
  scorer: ScorersListItem;
  featured: boolean;
  /** Makes the row a button that calls this, instead of a link to the scorer's page. */
  onSelect?: (scorer: ScorersListItem) => void;
  rowProps: ReturnType<ReturnType<typeof useDataListKeyboard>['getRowProps']>;
}

export function ScorerRow({ scorer, featured, onSelect, rowProps }: ScorerRowProps) {
  const { paths, Link } = useLinkComponent();

  const name = scorer.scorer.config?.name || scorer.id;
  const description = scorer.scorer.config?.description || '';
  const agentCount = scorer.agentIds?.length ?? 0;
  const workflowCount = scorer.workflowIds?.length ?? 0;
  const isTrajectory = scorer.scorer.config?.type === 'trajectory';

  const cells = (
    <>
      <DataList.NameCell>
        <span className="flex max-w-full min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate">{name}</span>
          {isTrajectory && (
            <Badge size="xs" variant="purple" className="shrink-0">
              trajectory
            </Badge>
          )}
        </span>
      </DataList.NameCell>
      <DataList.DescriptionCell>{description}</DataList.DescriptionCell>
      <DataList.Cell>
        <Badge size="xs" variant={scorer.source === 'code' ? 'blue' : 'neutral'}>
          {scorer.source}
        </Badge>
      </DataList.Cell>
      <DataList.TextCell align="center">{agentCount || ''}</DataList.TextCell>
      <DataList.TextCell align="center">{workflowCount || ''}</DataList.TextCell>
    </>
  );

  if (onSelect) {
    return (
      <DataList.RowButton featured={featured} onClick={() => onSelect(scorer)} {...rowProps}>
        {cells}
      </DataList.RowButton>
    );
  }

  return (
    <DataList.RowLink to={paths.scorerLink(scorer.id)} LinkComponent={Link} {...rowProps}>
      {cells}
    </DataList.RowLink>
  );
}
