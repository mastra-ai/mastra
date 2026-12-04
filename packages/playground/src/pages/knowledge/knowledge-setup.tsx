import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { IconSquareArrowTopRight } from '@mastra/playground-ui/icons/central/IconSquareArrowTopRight';

const SETUP_GUIDE = 'https://mastra.ai/docs/knowledge/overview#enable-in-an-existing-project';

export function KnowledgeSetup() {
  return (
    <EmptyState
      variant="fill"
      titleSlot="Set up Knowledge"
      descriptionSlot="Let your agent save and search notes across chats."
      actionSlot={
        <Button
          variant="ghost"
          render={<a href={SETUP_GUIDE} target="_blank" rel="noopener noreferrer" />}
          icon={<IconSquareArrowTopRight />}
        >
          Knowledge setup guide
        </Button>
      }
    />
  );
}
