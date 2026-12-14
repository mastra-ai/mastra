import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useNavigate } from 'react-router';
import { StudioScoreAsItemDialog } from '@/domains/scores/components/studio-score-as-item-dialog';
import { useTraceScoresPage } from '@/domains/traces/hooks/use-trace-scores-page';
import { paths } from '@/lib/app-routing';

/** The selected score of the trace, in its own drawer. */
export function TracesScoreDrawer() {
  const navigate = useNavigate();
  const { traceId, rootSpan } = useTracePanel();
  const { data } = useTraceScoresPage({ traceId, rootSpanId: rootSpan?.spanId });
  return (
    <TracesExplorer.ScoreDrawer
      scores={data?.scores}
      onOpenTrace={(id, spanId) => navigate(paths.traceLink(id, spanId))}
      renderDatasetDialog={dialog => <StudioScoreAsItemDialog {...dialog} />}
    />
  );
}
