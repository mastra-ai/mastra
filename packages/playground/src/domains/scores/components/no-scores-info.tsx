import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { IconPlusMedium } from '@mastra/playground-ui/icons/central/IconPlusMedium';
import { IconSquareArrowTopRight } from '@mastra/playground-ui/icons/central/IconSquareArrowTopRight';

export const NoScoresInfo = ({ onRunExperiment }: { onRunExperiment?: () => void }) => (
  <EmptyState
    variant="fill"
    layout="split"
    iconSlot={<EmptyStateArt name="scorers" />}
    titleSlot="No scores yet"
    descriptionSlot="Scores will appear here once a scorer evaluates agents or workflows. More info in the documentation."
    actionSlot={
      <div className="flex flex-wrap gap-2">
        {onRunExperiment && (
          <Button variant="primary" onClick={onRunExperiment} icon={<IconPlusMedium />}>
            New experiment
          </Button>
        )}
        <Button
          render={<a href="https://mastra.ai/en/docs/evals/overview" target="_blank" rel="noopener noreferrer" />}
          icon={<IconSquareArrowTopRight />}
        >
          Scorers documentation
        </Button>
      </div>
    }
  />
);
