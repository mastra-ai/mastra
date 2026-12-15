import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { IconSquareArrowTopRight } from '@mastra/playground-ui/icons/central/IconSquareArrowTopRight';

const KNOWLEDGE_DOCS = 'https://mastra.ai/docs/knowledge/overview';

/** Empty state for Studio's Knowledge page when there is nothing to browse, with a link to the Knowledge docs. */
export function KnowledgeSetup({
  title = 'Set up Knowledge',
  description = 'Let your agent save and search notes across chats.',
}: {
  title?: string;
  description?: string;
}) {
  return (
    <EmptyState
      variant="fill"
      layout="split"
      iconSlot={<EmptyStateArt name="knowledge" />}
      titleSlot={title}
      descriptionSlot={description}
      actionSlot={
        <Button
          render={<a href={KNOWLEDGE_DOCS} target="_blank" rel="noopener noreferrer" />}
          icon={<IconSquareArrowTopRight />}
        >
          Knowledge documentation
        </Button>
      }
    />
  );
}
