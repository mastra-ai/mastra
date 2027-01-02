import type { ReactNode } from 'react';
import { ThreadList, ThreadListSeparator } from '@/ds/components/ThreadList';
import { useIsMobile } from '@/hooks/use-is-mobile';
import { PanelToggleButton } from '@/lib/resize/panel-toggle-button';

export interface AgentConversationSidebarProps {
  newThreadSlot: ReactNode;
  children?: ReactNode;
  embedded?: boolean;
  isLoading?: boolean;
  onCollapse?: () => void;
}

/** Thread-list chrome shared by Studio and hosted agent pages; the host supplies navigation and actions. */
export const AgentConversationSidebar = ({
  newThreadSlot,
  children,
  embedded = false,
  isLoading = false,
  onCollapse,
}: AgentConversationSidebarProps) => {
  const isMobile = useIsMobile();

  return (
    <ThreadList embedded={embedded}>
      {/* Lines the hide button up with the collapsed panel's expand button: its top-2 less the list's p-1 and border. */}
      <div className="flex items-center gap-1 pt-[calc(var(--spacing)*2-var(--spacing)*1-1px)]">
        {newThreadSlot}
        {onCollapse && !isMobile && (
          <PanelToggleButton
            side="left"
            label="Hide threads panel"
            shortcut="{"
            onClick={onCollapse}
            className="shrink-0"
          />
        )}
      </div>
      <ThreadListSeparator />
      {!isLoading && <div className="pt-1">{children}</div>}
    </ThreadList>
  );
};
