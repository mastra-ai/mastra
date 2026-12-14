import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useTraceScores } from '@mastra/react/hooks/scores';
import { useNavigate } from 'react-router';
import { StudioScoreAsItemDialog } from '@/domains/scores/components/studio-score-as-item-dialog';
import { paths } from '@/lib/app-routing';

/** The selected score of the trace, in its own drawer. */
export function TracesScoreDrawer() {
  const navigate = useNavigate();
  const { traceId } = useTracePanel();
  const { data } = useTraceScores({ traceId, queryOptions: { enabled: !!traceId } });
  return (
    <TracesExplorer.ScoreDrawer
      scores={data?.scores}
      onOpenTrace={(id, spanId) => navigate(paths.traceLink(id, spanId))}
      renderDatasetDialog={dialog => <StudioScoreAsItemDialog {...dialog} />}
    />
  );
}
