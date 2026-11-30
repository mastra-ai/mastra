import * as React from 'react';

import { createDefaultRule } from '../utils';

import { canMoveInto, duplicateNode, getNode, insertNode, isRule, moveNode, nodeId } from './rule-tree';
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
  onRemove: () => void;
}) {
  const { root, maxDepth, commit, takeMenuFocus, move } = useRuleTree();
  const groupPath = path.slice(0, -1);
  const index = path[path.length - 1] ?? 0;
  const noun = isRule(node) ? 'rule' : 'group';

  // A row that moves to another group unmounts this menu before it can place focus, so the builder does it instead.
  // A row that stays in its group keeps this menu, which places focus once it has closed.
  const moveTo = (targetGroup: RulePath, at: number) => {
    const next = moveNode(root, path, targetGroup, at, maxDepth);
    if (!next) return;
    const sameGroup = targetGroup.length === groupPath.length && targetGroup.every((v, i) => v === groupPath[i]);
    commit(next, { focus: { selector: gripOf(nodeId(node)), viaMenu: sameGroup } });
  };
  const insertRule = (at: number) => {
    const rule = createDefaultRule();
    commit(insertNode(root, groupPath, at, rule), { focus: { selector: fieldOf(nodeId(rule)), viaMenu: true } });
  };
  const duplicate = () => {
    const next = duplicateNode(root, path);
    const copy = getNode(next, [...groupPath, index + 1]);
    commit(next, copy ? { focus: { selector: fieldOf(nodeId(copy)), viaMenu: true } } : undefined);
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
        onClick={() => {
          if (!move.consumeMoveClick()) setOpen(true);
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
        <DropdownMenu.Item variant="destructive" onSelect={onRemove}>
          Remove {noun}
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
