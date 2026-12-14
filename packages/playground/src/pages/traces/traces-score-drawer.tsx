import { TracesExplorer, useTracesSelection } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useTraceScore } from '@mastra/react/hooks/scores';
import { useNavigate } from 'react-router';
import { StudioScoreAsItemDialog } from '@/domains/scores/components/studio-score-as-item-dialog';
import { paths } from '@/lib/app-routing';

/**
 * The selected score, in its own drawer. The selection names it by id, so it loads by id: the Scores views list
 * ten scores a page, and the one picked may sit on a later page than the first.
 */
export function TracesScoreDrawer() {
  const navigate = useNavigate();
  const { traceId, scoreId } = useTracesSelection().selection;
  const { data } = useTraceScore({ traceId, scoreId, queryOptions: { enabled: !!traceId && !!scoreId } });
  return (
    <TracesExplorer.ScoreDrawer
      scores={data?.score ? [data.score] : undefined}
      onOpenTrace={(id, spanId) => navigate(paths.traceLink(id, spanId))}
      renderDatasetDialog={dialog => <StudioScoreAsItemDialog {...dialog} />}
    />
  );
}
