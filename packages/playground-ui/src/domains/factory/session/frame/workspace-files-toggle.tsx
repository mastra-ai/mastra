import { useState } from 'react';
import { SessionPanelToggle } from '../panel-frame';
import { cardRadiusClass, cardWidthStyle, popoverSizeClass } from '../thread/workspace-viewer/layout';
import type { WorkspacePanelSize } from '../thread/workspace-viewer/layout';
import { useWorkspacePanel } from './use-workspace-panel';

import { WorkspaceFilesContent } from './workspace-files-content';
import { Button } from '@/ds/components/Button';
import { Popover, PopoverContent, PopoverTrigger } from '@/ds/components/Popover';
import { IconSidebarSimpleRightWide } from '@/ds/icons/central/IconSidebarSimpleRightWide';
import { cn } from '@/lib/utils';

export function WorkspaceFilesToggle() {
  const { open, setOpen, hasContent, canDock } = useWorkspacePanel();
  const [size, setSize] = useState<WorkspacePanelSize>('compact');

  if (!hasContent) return null;

  const setPopoverOpen = (next: boolean) => {
    if (next) setSize('compact');
    setOpen(next);
  };

  if (canDock) return <SessionPanelToggle open={open} onOpenChange={setOpen} />;

  return (
    <Popover open={open} onOpenChange={setPopoverOpen}>
      <PopoverTrigger asChild>
        <Button size="icon-sm" variant={open ? 'default' : 'ghost'} aria-label="Session panel" aria-pressed={open}>
          <IconSidebarSimpleRightWide />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={8}
        style={cardWidthStyle}
        className={cn(
          'flex flex-col overflow-hidden p-0 transition-[width,height] duration-360 ease-out-custom [interpolate-size:allow-keywords] motion-reduce:transition-none',
          cardRadiusClass,
          popoverSizeClass[size],
        )}
      >
        <WorkspaceFilesContent visible={open} onSizeChange={setSize} />
      </PopoverContent>
    </Popover>
  );
}
