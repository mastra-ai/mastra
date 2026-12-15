import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { IconSquareArrowTopRight } from '@mastra/playground-ui/icons/central/IconSquareArrowTopRight';

export const WorkspaceNotConfigured = () => (
  <EmptyState
    variant="fill"
    layout="split"
    iconSlot={<EmptyStateArt name="workspaces" />}
    titleSlot="Workspace Not Configured"
    descriptionSlot="No workspace is configured. Add a workspace to your Mastra configuration to manage files, skills, and enable semantic search."
    actionSlot={
      <Button
        render={<a href="https://mastra.ai/en/docs/workspace/overview" target="_blank" rel="noopener noreferrer" />}
        icon={<IconSquareArrowTopRight />}
      >
        Workspaces documentation
      </Button>
    }
  />
);
