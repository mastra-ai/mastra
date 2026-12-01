import { DragDropContext } from '@hello-pangea/dnd';
import type { DropResult } from '@hello-pangea/dnd';
import { useState } from 'react';
import type { RefObject } from 'react';
import { SidebarCustomizeGroup } from './sidebar-customize-group';
import {
  addGroup,
  applySidebarLayout,
  emptySidebarLayout,
  isSidebarLayoutCustomized,
  moveGroup,
  moveLink,
  removeGroup,
  renameGroup,
  setLinkPlacement,
} from './sidebar-layout';
import type { SidebarLayout } from './sidebar-layout';
import type { SidebarSection } from './sidebar-sections';
import { Button } from '@/ds/components/Button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';

export type SidebarCustomizeDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocusRef: RefObject<HTMLElement | null>;
  sections: SidebarSection[];
  layout: SidebarLayout;
  onLayoutChange: (update: (layout: SidebarLayout) => SidebarLayout) => void;
};

/** Arranges the sidebar: drag links within and between groups, choose where each shows, and add groups. */
export function SidebarCustomizeDialog({
  open,
  onOpenChange,
  returnFocusRef,
  sections,
  layout,
  onLayoutChange,
}: SidebarCustomizeDialogProps) {
  const [addedKey, setAddedKey] = useState<string>();
  const groups = applySidebarLayout(sections, layout);

  function dropLink({ draggableId, destination }: DropResult) {
    if (!destination) return;
    onLayoutChange(current =>
      moveLink({
        layout: current,
        groups: applySidebarLayout(sections, current),
        id: draggableId,
        toGroup: destination.droppableId,
        index: destination.index,
      }),
    );
  }

  // An untitled group is named by where the app put it, so moving groups around doesn't rename it.
  const labelOf = (index: number) => {
    const group = groups[index];
    if (group?.title) return group.title;
    const home = sections.findIndex(section => section.key === group?.key);
    if (home === 0) return 'Top';
    return home === sections.length - 1 ? 'Bottom' : 'Untitled group';
  };

  const move = ({ id, toGroup, index }: { id: string; toGroup: string; index: number }) =>
    onLayoutChange(current =>
      moveLink({ layout: current, groups: applySidebarLayout(sections, current), id, toGroup, index }),
    );

  // Up from a group's first row lands at the end of the group above; down from its last, at the start of the one below.
  const movesFor = (groupIndex: number) => (index: number) => {
    const group = groups[groupIndex];
    const above = groups[groupIndex - 1];
    const below = groups[groupIndex + 1];
    const id = group?.links[index]?.id ?? '';
    const key = group?.key ?? '';
    const last = (group?.links.length ?? 0) - 1;
    const up =
      index > 0
        ? () => move({ id, toGroup: key, index: index - 1 })
        : above && (() => move({ id, toGroup: above.key, index: above.links.length }));
    const down =
      index < last
        ? () => move({ id, toGroup: key, index: index + 1 })
        : below && (() => move({ id, toGroup: below.key, index: 0 }));
    return { up: up || undefined, down: down || undefined };
  };

  function addNewGroup() {
    const [next, key] = addGroup({ layout, title: 'New group' });
    onLayoutChange(() => next);
    setAddedKey(key);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" finalFocus={returnFocusRef}>
        <DialogHeader>
          <DialogTitle>Customize sidebar</DialogTitle>
          <DialogDescription>
            Drag links to reorder them or move them between groups, and choose where each one shows. Changes save
            automatically in this browser.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="gap-3">
          <DragDropContext onDragEnd={dropLink}>
            {groups.map((group, index) => (
              <SidebarCustomizeGroup
                key={group.key}
                group={group}
                label={labelOf(index)}
                isFirst={index === 0}
                isLast={index === groups.length - 1}
                focusName={group.key === addedKey}
                movesFor={movesFor(index)}
                onPlacementChange={(id, placement) =>
                  onLayoutChange(current => setLinkPlacement({ layout: current, id, placement }))
                }
                onRename={title => onLayoutChange(current => renameGroup({ layout: current, key: group.key, title }))}
                onMove={offset =>
                  onLayoutChange(current =>
                    moveGroup({
                      layout: current,
                      groups: applySidebarLayout(sections, current),
                      key: group.key,
                      offset,
                    }),
                  )
                }
                onRemove={() => onLayoutChange(current => removeGroup({ layout: current, key: group.key }))}
              />
            ))}
          </DragDropContext>
          <Button variant="ghost" size="sm" icon={<IconPlusMedium />} onClick={addNewGroup}>
            Add group
          </Button>
        </DialogBody>
        <DialogFooter>
          <Button
            variant="ghost"
            icon={<IconArrowRotateCounterClockwise />}
            disabled={!isSidebarLayoutCustomized(layout)}
            onClick={() => onLayoutChange(() => emptySidebarLayout)}
            className="mr-auto"
          >
            Reset to default
          </Button>
          <Button variant="primary" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
