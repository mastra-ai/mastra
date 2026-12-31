import { Button } from '@mastra/playground-ui/components/Button';
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerInteractive,
  DrawerTitle,
} from '@mastra/playground-ui/components/Drawer';
import { ToolsIcon } from '@mastra/playground-ui/icons/ToolsIcon';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { SelectedToolList } from './selected-tool-list';
import { ToolList } from './tool-list';
import { SELECTED_TOOLKIT_SENTINEL, ToolkitList } from './toolkit-list';

interface ToolProviderDialogProps {
  provider: { id: string; name: string; description?: string } | null;
  onClose: () => void;
  selectedToolIds?: Record<string, { description?: string }>;
  onSubmit?: (providerId: string, tools: Map<string, string>) => void;
}

export function ToolProviderDialog({ provider, onClose, selectedToolIds, onSubmit }: ToolProviderDialogProps) {
  const [selectedToolkit, setSelectedToolkit] = useState<string | undefined>(undefined);
  const [localSelection, setLocalSelection] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    setSelectedToolkit(undefined);

    if (provider && selectedToolIds) {
      const initial = new Map<string, string>();
      for (const [id, config] of Object.entries(selectedToolIds)) {
        if (id.startsWith(`${provider.id}:`)) {
          initial.set(id, config.description || '');
        }
      }
      setLocalSelection(initial);
    } else {
      setLocalSelection(new Map());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally resets only when the dialog opens for a different provider
  }, [provider?.id]);

  const handleToggle = useCallback((toolId: string, description: string) => {
    setLocalSelection(prev => {
      const next = new Map(prev);
      if (next.has(toolId)) {
        next.delete(toolId);
      } else {
        next.set(toolId, description);
      }
      return next;
    });
  }, []);

  const handleSubmit = () => {
    if (provider && onSubmit) {
      onSubmit(provider.id, localSelection);
      onClose();
    }
  };

  const selectedIdSet = useMemo(
    () => (onSubmit ? new Set(localSelection.keys()) : undefined),
    [onSubmit, localSelection],
  );

  const selectionCount = localSelection.size;

  return (
    <Drawer
      side="right"
      variant="floating"
      overlay="visible"
      size="xl"
      open={!!provider}
      onOpenChange={open => {
        if (!open) onClose();
      }}
    >
      <DrawerContent>
        <DrawerHeader divided>
          <DrawerTitle>{provider?.name}</DrawerTitle>
          <DrawerDescription>{provider?.description ?? 'Browse tools from this provider'}</DrawerDescription>
        </DrawerHeader>
        <DrawerInteractive render={<div className="grid min-h-0 flex-1 grid-cols-[220px_1fr] overflow-hidden" />}>
          <div className="overflow-hidden border-r border-border">
            {provider && (
              <ToolkitList
                providerId={provider.id}
                selectedToolkit={selectedToolkit}
                onSelectToolkit={setSelectedToolkit}
                selectedCount={localSelection.size}
              />
            )}
          </div>

          <div className="overflow-hidden">
            {provider && selectedToolkit === SELECTED_TOOLKIT_SENTINEL ? (
              <SelectedToolList
                providerId={provider.id}
                selectedTools={localSelection}
                onToggle={onSubmit ? handleToggle : undefined}
              />
            ) : (
              provider && (
                <ToolList
                  providerId={provider.id}
                  toolkit={selectedToolkit}
                  selectedIds={selectedIdSet}
                  onToggle={onSubmit ? handleToggle : undefined}
                />
              )
            )}
          </div>
        </DrawerInteractive>
        {onSubmit && (
          <DrawerFooter divided>
            <Button icon={<ToolsIcon />} variant="primary" size="sm" onClick={handleSubmit}>
              {selectionCount > 0 ? `Add ${selectionCount} tool${selectionCount !== 1 ? 's' : ''}` : 'Add tools'}
            </Button>
          </DrawerFooter>
        )}
      </DrawerContent>
    </Drawer>
  );
}
