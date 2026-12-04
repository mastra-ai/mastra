import { useState } from 'react';
import type { RefObject } from 'react';
import { SidebarCustomizeGroup } from './sidebar-customize-group';
import { SidebarCustomizeGroupHeading } from './sidebar-customize-group-heading';
import { SidebarCustomizeLinks } from './sidebar-customize-links';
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
import { useCustomizeLinkMove } from './use-customize-link-move';
import type { CustomizeLinkTarget } from './use-customize-link-move';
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
  /** Full layout editing; otherwise only the optional links, shown or hidden. */
  reorderable: boolean;
  onLayoutChange: (update: (layout: SidebarLayout) => SidebarLayout) => void;
};

/** Arranges the sidebar: drag links within and between groups, choose where each shows, and add groups. */
export function SidebarCustomizeDialog({
  open,
  onOpenChange,
  returnFocusRef,
  sections,
  layout,
  reorderable,
  onLayoutChange,
}: SidebarCustomizeDialogProps) {
  const [addedKey, setAddedKey] = useState<string>();
  const arranged = applySidebarLayout(sections, layout);
  // A sidebar that can't be rearranged offers only the links it marked optional.
  const groups = reorderable
    ? arranged
    : arranged
        .map(group => ({ ...group, links: group.links.filter(link => link.optional) }))
        .filter(group => group.links.length > 0);

  const [focusGripId, setFocusGripId] = useState<string>();

  const move = ({ id, toGroup, index }: { id: string; toGroup: string; index: number }) =>
    onLayoutChange(current =>
      moveLink({ layout: current, groups: applySidebarLayout(sections, current), id, toGroup, index }),
    );

  // The line sits in a gap counted with the dragged row still in place; below it in its own group, that gap is one
  // index lower once the row leaves.
  const dropLink = (id: string, target: CustomizeLinkTarget) => {
    const from = groups.find(group => group.key === target.group)?.links.findIndex(link => link.id === id) ?? -1;
    const index = from !== -1 && target.index > from ? target.index - 1 : target.index;
    move({ id, toGroup: target.group, index });
  };
  const { gripProps, moving } = useCustomizeLinkMove({ onDrop: dropLink });

  // An untitled group is named by where the app put it, so moving groups around doesn't rename it.
  const labelOf = (index: number) => {
    const group = groups[index];
    if (group?.title) return group.title;
    const home = sections.findIndex(section => section.key === group?.key);
    if (home === 0) return 'Top';
    return home === sections.length - 1 ? 'Bottom' : 'Untitled group';
  };

  // Up from a group's first row lands at the end of the group above; down from its last, at the start of the one below.
  const movesFor = (groupIndex: number) => (index: number) => {
    const group = groups[groupIndex];
    const above = groups[groupIndex - 1];
    const below = groups[groupIndex + 1];
    const id = group?.links[index]?.id ?? '';
    const keyMove = (to: { toGroup: string; index: number }) => () => {
      move({ id, ...to });
      setFocusGripId(id);
    };
    const key = group?.key ?? '';
    const last = (group?.links.length ?? 0) - 1;
    const up =
      index > 0
        ? keyMove({ toGroup: key, index: index - 1 })
        : above && keyMove({ toGroup: above.key, index: above.links.length });
    const down =
      index < last ? keyMove({ toGroup: key, index: index + 1 }) : below && keyMove({ toGroup: below.key, index: 0 });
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
            {reorderable
              ? 'Drag links by their grip to reorder them or move them between groups, and choose where each one shows.'
              : 'Choose where each optional link shows.'}{' '}
            Changes save automatically in this browser.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="gap-3">
          <div data-customize-groups className="flex flex-col gap-3">
            {groups.map((group, index) => (
              <SidebarCustomizeGroup key={group.key} group={group} label={labelOf(index)}>
                <SidebarCustomizeGroupHeading
                  group={group}
                  label={labelOf(index)}
                  reorderable={reorderable}
                  isFirst={index === 0}
                  isLast={index === groups.length - 1}
                  focusName={group.key === addedKey}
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
                <SidebarCustomizeLinks
                  links={group.links}
                  dropIndex={moving?.target?.group === group.key ? moving.target.index : undefined}
                  movingId={moving?.id}
                  focusGripId={focusGripId}
                  gripProps={reorderable ? gripProps : undefined}
                  movesFor={movesFor(index)}
                  onPlacementChange={(id, placement) =>
                    onLayoutChange(current => setLinkPlacement({ layout: current, id, placement }))
                  }
                />
              </SidebarCustomizeGroup>
            ))}
          </div>
          {reorderable ? (
            <Button variant="ghost" size="sm" icon={<IconPlusMedium />} onClick={addNewGroup} className="self-start">
              Add group
            </Button>
          ) : null}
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
