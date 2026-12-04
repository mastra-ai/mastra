import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { useCopyToClipboard } from '@mastra/playground-ui/hooks/use-copy-to-clipboard';
import { IconArrowUpRight } from '@mastra/playground-ui/icons/central/IconArrowUpRight';
import { IconClipboard2 } from '@mastra/playground-ui/icons/central/IconClipboard2';
import { IconLibrary } from '@mastra/playground-ui/icons/central/IconLibrary';

const SETUP_GUIDE = 'https://mastra.ai/docs/knowledge/overview#enable-in-an-existing-project';
const AGENT_PROMPT = `Enable Knowledge in this existing Mastra project using this guide: ${SETUP_GUIDE}

Inspect the project's package versions and current Mastra, storage, server and agent configuration before editing. Preserve existing storage, agents, routes and unrelated settings, and reuse any Knowledge instance already configured. Follow the guide to register Knowledge, enable its tools, attach it to the appropriate agent and mount the Studio routes in the existing server configuration. Check dependency compatibility and explain any required upgrades. Run the project's relevant checks, then verify Knowledge in Studio after restarting mastra dev. Summarize the changes and anything still requiring my input.`;

export function KnowledgeSetup() {
  const { handleCopy, isCopied } = useCopyToClipboard({ text: AGENT_PROMPT, copyMessage: 'Setup prompt copied' });

  return (
    <EmptyState
      variant="fill"
      iconSlot={<IconLibrary />}
      titleSlot="Set up Knowledge"
      descriptionSlot="Let your agent save and search notes across chats. Follow the setup guide or copy a prompt for your coding agent."
      actionSlot={
        <div className="flex flex-wrap items-center justify-center gap-3">
          <Button
            variant="primary"
            render={<a href={SETUP_GUIDE} target="_blank" rel="noopener noreferrer" />}
            iconEnd={<IconArrowUpRight />}
          >
            Setup guide
          </Button>
          <Button onClick={handleCopy} icon={<IconClipboard2 />}>
            {isCopied ? 'Copied' : 'Copy setup prompt'}
          </Button>
        </div>
      }
    />
  );
}
