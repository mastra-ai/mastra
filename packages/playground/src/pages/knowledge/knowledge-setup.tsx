import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { IconArrowUpRight } from '@mastra/playground-ui/icons/central/IconArrowUpRight';
import { IconLibrary } from '@mastra/playground-ui/icons/central/IconLibrary';

const SETUP_GUIDE = 'https://mastra.ai/docs/knowledge/overview#enable-in-an-existing-project';

export function KnowledgeSetup() {
  return (
    <EmptyState
      variant="fill"
      iconSlot={<IconLibrary />}
      titleSlot="Set up Knowledge"
      descriptionSlot="Let your agent save and search notes across chats."
      actionSlot={
        <Button
          variant="primary"
          render={<a href={SETUP_GUIDE} target="_blank" rel="noopener noreferrer" />}
          iconEnd={<IconArrowUpRight />}
        >
          Setup guide
        </Button>
      }
    />
  );
}
