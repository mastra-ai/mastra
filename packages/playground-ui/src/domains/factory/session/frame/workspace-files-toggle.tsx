import { useState } from 'react';
import { SessionPanelToggle } from '../panel-frame';
import { PanelStack } from '../panel-stack';
import {
  cardRadiusClass,
  cardWidthStyle,
  popoverCardHeightClass,
  popoverTrackClass,
  popoverWidthClass,
} from '../thread/workspace-viewer/layout';
import type { WorkspacePanelSize } from '../thread/workspace-viewer/layout';
import { useWorkspacePanel } from './use-workspace-panel';

import { WorkspaceFilesContent } from './workspace-files-content';
import { Button } from '@/ds/components/Button';
import { Popover, PopoverContent, PopoverTrigger } from '@/ds/components/Popover';
import { IconSidebarSimpleRightWide } from '@/ds/icons/central/IconSidebarSimpleRightWide';
import { overlaySurfaceStyle } from '@/ds/primitives/raised-surface';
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
        padding="flush"
        cards
        className={cn(cardRadiusClass, popoverTrackClass, popoverWidthClass[size])}
      >
        <PanelStack
          full={size !== 'compact'}
          card={{
            className: cn(
              overlaySurfaceStyle,
              cardRadiusClass,
              popoverCardHeightClass[size],
              'transition-[height] duration-360 ease-out-custom [interpolate-size:allow-keywords] motion-reduce:transition-none',
            ),
          }}
        >
          <WorkspaceFilesContent visible={open} onSizeChange={setSize} />
        </PanelStack>
      </PopoverContent>
    </Popover>
  );
}
