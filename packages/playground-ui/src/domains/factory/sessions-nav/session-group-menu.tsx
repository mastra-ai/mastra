import type { KeyboardEvent } from 'react';

import type { SessionGroupHeading } from './session-nav-item';
import { ContentBlock, ContentBlocks } from '@/ds/components/ContentBlocks';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import type { DropdownMenuRadioOption } from '@/ds/components/DropdownMenu';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconDotGrid2x3 } from '@/ds/icons/central/IconDotGrid2x3';
import { IconLayoutGrid1 } from '@/ds/icons/central/IconLayoutGrid1';
import { menuItemCheckClass, menuItemClass } from '@/ds/primitives/menu-item';
import { overlaySurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

const MOVE_STEP_BY_KEY: Record<string, -1 | 1> = { ArrowUp: -1, ArrowDown: 1 };

const DRAG_HANDLE_CLASS = 'text-muted-foreground flex size-5 shrink-0 cursor-grab items-center justify-center';

function GroupDragPreview({ label, visible }: { label: string; visible: boolean }) {
  return (
    <div className={cn(overlaySurfaceStyle, 'flex items-center rounded-lg text-foreground/90')}>
      <span className={cn(DRAG_HANDLE_CLASS, 'cursor-grabbing')}>
        <IconDotGrid2x3 className="size-icon-sm" aria-hidden />
      </span>
      <div className={cn(menuItemClass, 'flex-1')}>
        <span>{label}</span>
        {visible && (
          <span className={menuItemCheckClass}>
            <IconCheckmark2Medium aria-hidden />
          </span>
        )}
      </div>
    </div>
  );
}

/** "Group" submenu: pick what to group by, then show, hide and reorder the groups. */
export function SessionGroupMenu<GroupBy extends string>({
  groupBy,
  options,
  onGroupByChange,
  groups,
  hiddenKeys,
  onVisibilityChange,
  onOrderChange,
}: {
  groupBy: GroupBy | 'none';
  /** Include a `none` option to offer a flat list. */
  options: readonly DropdownMenuRadioOption<GroupBy | 'none'>[];
  onGroupByChange: (groupBy: GroupBy | 'none') => void;
  groups: readonly SessionGroupHeading[];
  hiddenKeys: readonly string[];
  onVisibilityChange: (key: string, visible: boolean) => void;
  onOrderChange: (keys: string[]) => void;
}) {
  const groupKeys = groups.map(group => group.key);
  const isVisible = (key: string) => !hiddenKeys.includes(key);

  const moveGroupWithKeyboard = (event: KeyboardEvent, key: string) => {
    const step = MOVE_STEP_BY_KEY[event.key];
    if (!event.altKey || step === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    const from = groupKeys.indexOf(key);
    const to = from + step;
    if (to < 0 || to >= groupKeys.length) return;
    onOrderChange(groupKeys.toSpliced(from, 1).toSpliced(to, 0, key));
  };

  return (
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger hint={options.find(option => option.value === groupBy)?.label}>
        <IconLayoutGrid1 aria-hidden />
        <span>Group</span>
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent>
        <DropdownMenu.RadioSub
          label="Group by"
          icon={<IconLayoutGrid1 aria-hidden />}
          options={options}
          value={groupBy}
          onValueChange={onGroupByChange}
        />
        {groupBy !== 'none' && (
          <>
            <DropdownMenu.Separator />
            <ContentBlocks
              items={groups}
              onChange={reordered => onOrderChange(reordered.map(group => group.key))}
              renderDragPreview={group => <GroupDragPreview label={group.label} visible={isVisible(group.key)} />}
            >
              {groups.map((group, index) => (
                <ContentBlock key={group.key} draggableId={group.key} index={index}>
                  {dragHandleProps => (
                    <div className="flex items-center">
                      <span
                        {...dragHandleProps}
                        tabIndex={-1}
                        aria-hidden
                        className={DRAG_HANDLE_CLASS}
                        onClick={event => event.stopPropagation()}
                        onPointerDown={event => event.stopPropagation()}
                      >
                        <IconDotGrid2x3 className="size-icon-sm" aria-hidden />
                      </span>
                      <DropdownMenu.CheckboxItem
                        className="flex-1"
                        aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                        onKeyDown={event => moveGroupWithKeyboard(event, group.key)}
                        checked={isVisible(group.key)}
                        onCheckedChange={visible => onVisibilityChange(group.key, visible)}
                      >
                        <span>{group.label}</span>
                      </DropdownMenu.CheckboxItem>
                    </div>
                  )}
                </ContentBlock>
              ))}
            </ContentBlocks>
          </>
        )}
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>
  );
}
