import { DataPanel } from '@mastra/playground-ui/components/DataPanel';
import { Drawer, DrawerContent } from '@mastra/playground-ui/components/Drawer';
import { IconSignalTower } from '@mastra/playground-ui/icons/central/IconSignalTower';
import { Icon } from '@mastra/playground-ui/icons/Icon';
import { useEventDrawerParam } from '../../hooks/use-event-drawer-param';
import { McpEventDrawerBody } from './mcp-event-drawer-body';

/** The side drawer an MCP event type opens in, driven by `?event=`. */
export function McpEventDrawer({ serverId }: { serverId: string }) {
  const { eventName, close } = useEventDrawerParam();

  return (
    <Drawer
      side="right"
      open={eventName !== undefined}
      onOpenChange={open => {
        if (!open) close();
      }}
    >
      <DrawerContent aria-label={eventName ?? ''} showCloseButton={false}>
        <DataPanel.Header>
          <DataPanel.Heading>
            <Icon size="sm" tone="muted">
              <IconSignalTower />
            </Icon>
            <span className="truncate">{eventName}</span>
          </DataPanel.Heading>
          <DataPanel.HeaderActions>
            <DataPanel.CloseButton tooltip="Close event" onClick={close} />
          </DataPanel.HeaderActions>
        </DataPanel.Header>
        <DataPanel.Content blocks>
          {/* Keyed by event, so switching events closes the previous stream and starts the body fresh. */}
          {eventName && <McpEventDrawerBody key={eventName} serverId={serverId} eventName={eventName} />}
        </DataPanel.Content>
      </DrawerContent>
    </Drawer>
  );
}
