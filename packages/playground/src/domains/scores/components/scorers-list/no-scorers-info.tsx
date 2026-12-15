import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { IconSquareArrowTopRight } from '@mastra/playground-ui/icons/central/IconSquareArrowTopRight';

export const NoScorersInfo = () => (
  <EmptyState
    variant="fill"
    layout="split"
    iconSlot={<EmptyStateArt name="scorers" />}
    titleSlot="No Scorers yet"
    descriptionSlot="Configure scorers in code to get started. More info in the documentation."
    actionSlot={
      <Button
        render={<a href="https://mastra.ai/docs/evals/overview" target="_blank" rel="noopener noreferrer" />}
        icon={<IconSquareArrowTopRight />}
      >
        Scorers documentation
      </Button>
    }
  />
);
