import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useScorers, useTriggerScorer } from '@mastra/react/hooks/scores';

/** Mounted only while the dialog is open, so the scorers load when the reader asks to score. */
export function StudioScorerPicker() {
  const scorers = useScorers();
  const triggerScorer = useTriggerScorer();
  if (scorers.isLoading) return <TracePanel.ScorerPickerSkeleton />;
  if (scorers.error) return <TracePanel.ScorerPickerError />;
  if (!scorers.data) return null;
  return <TracePanel.ScorerPicker scorers={scorers.data} onTriggerScorer={triggerScorer.mutateAsync} />;
}
