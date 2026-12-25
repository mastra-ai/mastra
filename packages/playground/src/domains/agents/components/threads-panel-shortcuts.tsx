import { useThreadsPanel } from '@mastra/playground-ui/domains/agents/chat';
import { useKeydown } from '@mastra/playground-ui/keyboard/use-keydown';

/**
 * `{` toggles the agent page's left panel (threads on Chat, configuration on Editor).
 * Rendered inside the agent `KeyboardScope`, so the binding only exists while one of
 * those pages is mounted. On mobile the panel is a drawer and never registers, so
 * the shortcut is a no-op there.
 */
export const ThreadsPanelShortcuts = () => {
  const threadsPanel = useThreadsPanel();
  useKeydown({ '{': () => threadsPanel?.toggle() });

  return null;
};
