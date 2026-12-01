import { Draggable, Droppable } from '@hello-pangea/dnd';
import type { DraggableChildrenFn, DroppableProvided, DroppableStateSnapshot } from '@hello-pangea/dnd';
import { SidebarCustomizeRow } from './sidebar-customize-row';
import type { SidebarCustomizeRowMoves } from './sidebar-customize-row';
import type { SidebarLayoutGroup } from './sidebar-layout';
import type { SidebarLinkPlacement } from './sidebar-visibility';
import { Button } from '@/ds/components/Button';
import { Input } from '@/ds/components/Input';
import { Txt } from '@/ds/components/Txt';
import { IconChevronDownMedium } from '@/ds/icons/central/IconChevronDownMedium';
import { IconChevronTopMedium } from '@/ds/icons/central/IconChevronTopMedium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { SettingsContainer } from '@/ds/new/settings';

/** A group in Customize sidebar: its name, its actions, and its links in an inset card that links drop into. */
export function SidebarCustomizeGroup({
  group,
  label,
  isFirst,
  isLast,
  focusName,
  movesFor,
  onPlacementChange,
  onRename,
  onMove,
  onRemove,
}: {
  group: SidebarLayoutGroup;
  /** The group's name as the sidebar shows it, or a stand-in for the untitled top group. */
  label: string;
  isFirst: boolean;
  isLast: boolean;
  /** Just added, so its name is ready to type. */
  focusName: boolean;
  /** The moves the row at `index` offers besides dragging. */
  movesFor: (index: number) => SidebarCustomizeRowMoves;
  onPlacementChange: (id: string, placement: SidebarLinkPlacement) => void;
  onRename: (title: string) => void;
  onMove: (offset: -1 | 1) => void;
  onRemove: () => void;
}) {
  // A dialog is a transformed ancestor, so the dragged row renders on document.body to stay under the pointer.
  const renderClone: DraggableChildrenFn = (provided, _snapshot, { source }) => {
    const item = group.links[source.index];
    return (
      <div
        ref={provided.innerRef}
        {...provided.draggableProps}
        className="rounded-lg bg-card px-3.5 py-1 shadow-raised"
      >
        {item ? (
          <SidebarCustomizeRow item={item} dragHandleProps={provided.dragHandleProps} onPlacementChange={() => {}} />
        ) : null}
      </div>
    );
  };

  return (
    <section aria-label={label} className="space-y-1.5">
      <div className="flex min-h-8 items-center gap-2">
        {group.custom ? (
          <Input
            size="sm"
            aria-label="Group name"
            defaultValue={group.title}
            autoFocus={focusName}
            onFocus={event => {
              if (focusName) event.currentTarget.select();
            }}
            onChange={event => onRename(event.target.value)}
            className="max-w-60"
          />
        ) : (
          <Txt as="h3" variant="label" tone="muted" className="flex-1">
            {label}
          </Txt>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Move ${label} up`}
            disabled={isFirst}
            onClick={() => onMove(-1)}
          >
            <IconChevronTopMedium />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Move ${label} down`}
            disabled={isLast}
            onClick={() => onMove(1)}
          >
            <IconChevronDownMedium />
          </Button>
          {group.custom ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Delete ${label}`}
              tooltip="Delete group"
              onClick={onRemove}
            >
              <IconCrossMedium />
            </Button>
          ) : null}
        </span>
      </div>
      <SettingsContainer className="*:py-1!">
        <Droppable droppableId={group.key} renderClone={renderClone}>
          {(provided: DroppableProvided, snapshot: DroppableStateSnapshot) => (
            <div ref={provided.innerRef} {...provided.droppableProps} className="flex min-h-8 flex-col">
              {group.links.map((item, index) => (
                <Draggable key={item.id} draggableId={item.id} index={index}>
                  {draggable => (
                    <div
                      ref={draggable.innerRef}
                      {...draggable.draggableProps}
                      className="border-separator py-0.5 not-first:border-t"
                    >
                      <SidebarCustomizeRow
                        item={item}
                        dragHandleProps={draggable.dragHandleProps}
                        moves={movesFor(index)}
                        onPlacementChange={placement => onPlacementChange(item.id, placement)}
                      />
                    </div>
                  )}
                </Draggable>
              ))}
              {provided.placeholder}
              {group.links.length === 0 && !snapshot.isDraggingOver ? (
                <Txt as="p" variant="body-sm" tone="muted" className="flex min-h-8 items-center">
                  Drag links here.
                </Txt>
              ) : null}
            </div>
          )}
        </Droppable>
      </SettingsContainer>
    </section>
  );
}
