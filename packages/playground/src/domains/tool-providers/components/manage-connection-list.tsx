import { Button } from '@mastra/playground-ui/components/Button';
import { DialogBody, DialogFooter } from '@mastra/playground-ui/components/Dialog';
import { Entity, EntityContent, EntityName } from '@mastra/playground-ui/components/Entity';
import { IconChevronRightMedium } from '@mastra/playground-ui/icons/central/IconChevronRightMedium';
import { IconPlusMedium } from '@mastra/playground-ui/icons/central/IconPlusMedium';
import { Icon } from '@mastra/playground-ui/icons/Icon';
import type { ManageableConnection } from './manage-connection-dialog';

interface ManageConnectionListProps {
  connections: ManageableConnection[];
  testIdPrefix: string;
  onSelect: (connectionId: string) => void;
  onAddConnection?: () => void;
  addingConnection?: boolean;
  disabled?: boolean;
}

export const ManageConnectionList = ({
  connections,
  testIdPrefix,
  onSelect,
  onAddConnection,
  addingConnection = false,
  disabled = false,
}: ManageConnectionListProps) => {
  return (
    <>
      <DialogBody data-testid={`${testIdPrefix}-list`}>
        <div className="flex flex-col gap-2" role="list">
          {connections.map(connection => (
            <Entity key={connection.connectionId} align="center" interactive className="relative">
              <EntityContent className="min-w-0">
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onSelect(connection.connectionId)}
                  data-testid={`${testIdPrefix}-list-item-${connection.connectionId}`}
                  className="flex w-full items-center justify-between gap-2 text-left outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-border-focus"
                >
                  <EntityName truncate>{connection.label?.trim() || 'Unnamed connection'}</EntityName>
                  <Icon tone="muted" className="shrink-0">
                    <IconChevronRightMedium />
                  </Icon>
                </button>
              </EntityContent>
            </Entity>
          ))}
        </div>
      </DialogBody>
      {onAddConnection && (
        <DialogFooter>
          <Button
            type="button"
            onClick={onAddConnection}
            disabled={disabled}
            data-testid={`${testIdPrefix}-add`}
            icon={<IconPlusMedium />}
            loading={addingConnection}
          >
            Add connection
          </Button>
        </DialogFooter>
      )}
    </>
  );
};
