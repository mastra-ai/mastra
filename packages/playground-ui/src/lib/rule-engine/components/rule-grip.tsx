import * as React from 'react';

import type { RuleGroup } from '../types';
import { createDefaultRule } from '../utils';

import { canMoveInto, duplicateNode, getNode, insertNode, isRule, moveNode } from './rule-tree';
import type { RuleNode, RulePath } from './rule-tree';
import { fieldOf, gripOf, useRuleTree } from './rule-tree-context';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconDotGrid2x3 } from '@/ds/icons/central/IconDotGrid2x3';

/** The grip: drag it to reorder the row in its group, or click it for everything else the row can do. */
export function RuleGrip({
  node,
  path,
  siblings,
  onRemove,
}: {
  node: RuleNode;
  path: RulePath;
  siblings: number;
  onRemove: (options?: { fromMenu?: boolean }) => void;
}) {
  const { root, maxDepth, commit, takeMenuFocus, move } = useRuleTree();
  const groupPath = path.slice(0, -1);
  const index = path[path.length - 1] ?? 0;
  const noun = isRule(node) ? 'rule' : 'group';

  // Rows are keyed by position, so this menu stays mounted while a row still sits at `path`, and it places focus
  // itself once it has closed. When the position empties, the menu unmounts and the builder places focus instead.
  const commitFromMenu = (next: RuleGroup, selector: string) => {
    commit(next, { focus: { selector, viaMenu: getNode(next, path) !== undefined } });
  };
  const moveTo = (targetGroup: RulePath, at: number) => {
    const moved = moveNode(root, path, targetGroup, at, maxDepth);
    if (moved) commitFromMenu(moved.root, gripOf(moved.path));
  };
  const insertRule = (at: number) => {
    commitFromMenu(insertNode(root, groupPath, at, createDefaultRule()), fieldOf([...groupPath, at]));
  };
  const duplicate = () => {
    commitFromMenu(duplicateNode(root, path), fieldOf([...groupPath, index + 1]));
  };

  const abovePath = [...groupPath, index - 1];
  const above = index > 0 ? getNode(root, abovePath) : undefined;
  const canMoveIn = above !== undefined && !isRule(above) && canMoveInto(root, path, abovePath, maxDepth);
  const canMoveOut = path.length > 1;
  const [open, setOpen] = React.useState(false);

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next, details) => {
        // Base UI opens a menu on press, but a press on the grip may become a move. The menu waits for the click,
        // and the click that ends a move is skipped.
        if (next && ['pointerdown', 'mousedown', 'touchstart'].includes(details.event.type)) return;
        setOpen(next);
      }}
    >
      <DropdownMenu.Trigger
        {...move.gripProps(path)}
        data-rule-grip=""
        variant="ghost"
        size="icon-sm"
        aria-label={`${isRule(node) ? 'Rule' : 'Group'} actions`}
        tooltip="Drag to move, or click for more actions."
        className="shrink-0 cursor-grab active:cursor-grabbing"
        onClick={event => {
          // The click that ends a move opens nothing. Base UI's own click handler would still open the menu, for
          // example after a key press mid-drag resets how it tracks the press, so it is stopped here too.
          if (move.consumeMoveClick()) {
            event.preventBaseUIHandler();
            return;
          }
          setOpen(true);
        }}
      >
        <IconDotGrid2x3 />
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="start" finalFocus={takeMenuFocus}>
        <DropdownMenu.Item onSelect={() => insertRule(index)}>Add rule above</DropdownMenu.Item>
        <DropdownMenu.Item onSelect={() => insertRule(index + 1)}>Add rule below</DropdownMenu.Item>
        <DropdownMenu.Item onSelect={duplicate}>Duplicate {noun}</DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item disabled={index === 0} onSelect={() => moveTo(groupPath, index - 1)}>
          Move up
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={index === siblings - 1}
          // Gap positions count the row itself, so the gap after the next row is two places on.
          onSelect={() => moveTo(groupPath, index + 2)}
        >
          Move down
        </DropdownMenu.Item>
        {canMoveIn && (
          <DropdownMenu.Item onSelect={() => moveTo(abovePath, above.conditions.length)}>
            Move into group above
          </DropdownMenu.Item>
        )}
        {canMoveOut && (
          <DropdownMenu.Item
            onSelect={() => moveTo(groupPath.slice(0, -1), (groupPath[groupPath.length - 1] ?? 0) + 1)}
          >
            Move out of group
          </DropdownMenu.Item>
        )}
        <DropdownMenu.Separator />
        <DropdownMenu.Item variant="destructive" onSelect={() => onRemove({ fromMenu: true })}>
          Remove {noun}
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
