import { CommandDialog, CommandKeyHints } from '@mastra/playground-ui/components/Command';
import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';

import { FactoryGlobalSearchContent } from './FactoryGlobalSearchContent';

export function GlobalSearchDialog({ closeSearch }: { closeSearch: () => void }) {
  const { factoryProjectId: factoryId } = useSessionHost();
  const updateOpen = (open: boolean) => {
    if (!open) closeSearch();
  };

  return (
    <CommandDialog
      open
      onOpenChange={updateOpen}
      variant="inset"
      size="lg"
      showOverlay
      footer={<CommandKeyHints />}
      title="Global search"
      description="Search navigation, Factories, work sessions, review sessions, and user sessions."
      commandLabel="Search MastraCode"
    >
      {factoryId && <FactoryGlobalSearchContent factoryId={factoryId} closeSearch={closeSearch} />}
    </CommandDialog>
  );
}
