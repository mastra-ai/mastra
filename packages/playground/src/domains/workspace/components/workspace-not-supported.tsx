import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { IconSquareArrowTopRight } from '@mastra/playground-ui/icons/central/IconSquareArrowTopRight';

export const WorkspaceNotSupported = () => (
  <EmptyState
    variant="fill"
    layout="split"
    iconSlot={<EmptyStateArt name="upgrade" />}
    titleSlot="Workspace Not Supported"
    descriptionSlot={
      <>
        The workspace feature requires a newer version of <code className="text-foreground">@mastra/core</code>. Please
        upgrade your dependencies to enable workspace functionality.
      </>
    }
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
