import type * as React from 'react';

import type { Rule } from '../types';
import { createDefaultRule, createDefaultRuleGroup } from '../utils';

import { DropZone } from './rule-drop-zone';
import { RuleItem } from './rule-item';
import { countRules, insertNode, isRule, nodeId } from './rule-tree';
import type { RulePath, RuleTreeGroup } from './rule-tree';
import { fieldOf, useRuleTree } from './rule-tree-context';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';
import { IconFolderAddRight } from '@/ds/icons/central/IconFolderAddRight';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { SettingsContainer } from '@/ds/new/settings/settings-container';

/** One level of a rule group: a settings card whose rows are its conditions, a nested group being a card of its own. */
export function RuleGroupView({
  group,
  path,
  onRemove,
  footerEnd,
}: {
  group: RuleTreeGroup;
  path: RulePath;
  onRemove?: () => void;
  footerEnd?: React.ReactNode;
}) {
  const { root, maxDepth, commit } = useRuleTree();
  const isRoot = path.length === 0;
  const canNest = path.length < maxDepth - 1;
  const ruleCount = countRules(group);

  const add = (node: Rule | RuleTreeGroup) => {
    const first = isRule(node) ? node : node.conditions[0];
    commit(insertNode(root, path, group.conditions.length, node), {
      focus: first ? { selector: fieldOf(nodeId(first)) } : undefined,
    });
  };

  return (
    <SettingsContainer
      role="group"
      aria-label={`Conditions joined with ${group.operator.toLowerCase()}`}
      // Outside a dialog the root is a card, so nested groups render as insets inside it.
      data-surface={isRoot ? 'card' : undefined}
      className={isRoot ? undefined : 'flex-1'}
    >
      {!isRoot && (
        <div className="flex h-control-sm min-w-0 items-center gap-2">
          <Txt as="span" variant="label" tone="ink">
            Group
          </Txt>
          <Txt as="span" variant="label" tone="muted" className="truncate tabular-nums">
            {ruleCount} {ruleCount === 1 ? 'condition' : 'conditions'}
          </Txt>
          {onRemove && (
            <Button
              type="button"
              onClick={onRemove}
              tooltip="Remove group"
              size="icon-sm"
              variant="ghost"
              className="ml-auto shrink-0"
            >
              <TrashIcon />
            </Button>
          )}
        </div>
      )}

      {group.conditions.map((node, index) => (
        <RuleItem key={nodeId(node)} node={node} path={[...path, index]} group={group} groupPath={path} />
      ))}

      <div className="relative flex flex-wrap items-center gap-1">
        <DropZone group={path} index={group.conditions.length} />
        <Button
          type="button"
          onClick={() => add(createDefaultRule())}
          variant="ghost"
          size="sm"
          icon={<IconPlusMedium />}
        >
          Add rule
        </Button>
        {canNest && (
          <Button
            type="button"
            onClick={() => add(createDefaultRuleGroup(group.operator === 'AND' ? 'OR' : 'AND'))}
            variant="ghost"
            size="sm"
            icon={<IconFolderAddRight />}
          >
            Add group
          </Button>
        )}
        {footerEnd}
      </div>
    </SettingsContainer>
  );
}
