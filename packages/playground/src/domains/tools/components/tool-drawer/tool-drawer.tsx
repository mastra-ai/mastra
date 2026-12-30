import { DataPanel } from '@mastra/playground-ui/components/DataPanel';
import { Drawer, DrawerContent } from '@mastra/playground-ui/components/Drawer';
import { Icon } from '@mastra/playground-ui/icons/Icon';
import { ToolsIcon } from '@mastra/playground-ui/icons/ToolsIcon';
import type { ReactNode } from 'react';
import { useToolDrawerParam } from '../../hooks/use-tool-drawer-param';
import { OpenToolProvider } from './open-tool-context';

export interface ToolDrawerProps {
  /** The drawer's body, e.g. one that loads the tool from the agent or MCP server; it reads the tool with `useOpenToolId`. */
  children: ReactNode;
}

/** The side drawer every entry point opens a tool in, driven by `?tool=`: tool icon and name, close on the right. */
export function ToolDrawer({ children }: ToolDrawerProps) {
  const { toolId, close } = useToolDrawerParam();

  return (
    <Drawer
      side="right"
      open={toolId !== undefined}
      onOpenChange={open => {
        if (!open) close();
      }}
    >
      <DrawerContent aria-label={toolId ?? ''} showCloseButton={false}>
        <DataPanel.Header>
          <DataPanel.Heading>
            <Icon size="sm" tone="muted">
              <ToolsIcon />
            </Icon>
            <span className="truncate">{toolId}</span>
          </DataPanel.Heading>
          <DataPanel.HeaderActions>
            <DataPanel.CloseButton tooltip="Close tool" onClick={close} />
          </DataPanel.HeaderActions>
        </DataPanel.Header>
        <DataPanel.Content blocks>
          {/* Keyed by tool, so switching tools starts the body fresh: new queries, empty form and response. */}
          {toolId && (
            <OpenToolProvider key={toolId} value={toolId}>
              {children}
            </OpenToolProvider>
          )}
        </DataPanel.Content>
      </DrawerContent>
    </Drawer>
  );
}
