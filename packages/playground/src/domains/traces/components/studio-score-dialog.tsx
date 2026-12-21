import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { StudioScorerPicker } from './studio-scorer-picker';

/** "Score trace"'s dialog, with the scorers of the Mastra server. */
export function StudioScoreDialog() {
  return (
    <TracePanel.ScoreDialog>
      <StudioScorerPicker />
    </TracePanel.ScoreDialog>
  );
}
