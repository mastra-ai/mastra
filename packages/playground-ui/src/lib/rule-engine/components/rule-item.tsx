import type { Rule } from '../types';
import { createDefaultRule } from '../utils';

import { RuleConnector } from './rule-connector';
import { DropZone } from './rule-drop-zone';
import { RuleGrip } from './rule-grip';
import { RuleGroupView } from './rule-group-view';
import { InsertHere } from './rule-insert-here';
import { isElementRuleGroup } from './rule-operator-change';
import { RuleRow } from './rule-row';
import {
  getNode,
  insertNode,
  isRule,
  pathAfterRemoval,
  pathKey,
  removeNode,
  replaceNode,
  setGroupOperator,
} from './rule-tree';
import type { RuleNode, RulePath, RuleTreeGroup } from './rule-tree';
import { ACTION_ADD_FIRST, fieldOf, useRuleTree } from './rule-tree-context';
import { transitions } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

/** One condition of a group: its grip, its "Where", "and" or "or", and the rule or nested group itself. */
export function RuleItem({
  node,
  path,
  group,
  groupPath,
}: {
  node: RuleNode;
  path: RulePath;
  group: RuleTreeGroup;
  groupPath: RulePath;
}) {
  const { root, schema, commit } = useRuleTree();
  const id = pathKey(path);
  const index = path[path.length - 1] ?? 0;

  const remove = ({ fromMenu = false }: { fromMenu?: boolean } = {}) => {
    const next = removeNode(root, path);
    const target = pathAfterRemoval(next, path);
    // From the grip's menu, the menu places focus when its row survives (the next row moves up into it).
    const viaMenu = fromMenu && getNode(next, path) !== undefined;
    commit(next, { focus: { selector: target ? fieldOf(target) : ACTION_ADD_FIRST, viaMenu } });
  };

  const changeRule = (previous: Rule, next: Rule) => {
    // Typing into one value is one change to undo, not one per keystroke. Adding or picking item conditions is a step
    // each, and so is typing into another item condition.
    const onlyValue = previous.field === next.field && previous.operator === next.operator;
    const typedInto = onlyValue ? typedItemCondition(previous.value, next.value) : null;
    const coalesce =
      !onlyValue || typedInto === null ? undefined : `value:${id}${typedInto < 0 ? '' : `:${typedInto}`}`;
    commit(replaceNode(root, path, next), { coalesce });
  };

  const insertHere = () => {
    const rule = createDefaultRule();
    commit(insertNode(root, groupPath, index, rule), { focus: { selector: fieldOf(path) } });
  };

  return (
    <div
      data-rule-row={id}
      className={cn(
        'relative flex min-w-0 flex-col gap-2 data-moving:opacity-50 sm:flex-row sm:items-start',
        transitions.opacity,
        'motion-reduce:transition-none',
      )}
    >
      <DropZone group={groupPath} index={index} />
      {index > 0 && <InsertHere onInsert={insertHere} />}
      <div className="flex shrink-0 items-center gap-1">
        <RuleGrip node={node} path={path} siblings={group.conditions.length} onRemove={remove} />
        <RuleConnector
          index={index}
          operator={group.operator}
          onChange={operator => commit(setGroupOperator(root, groupPath, operator))}
        />
      </div>
      {isRule(node) ? (
        <RuleRow
          schema={schema}
          rule={node}
          onChange={next => changeRule(node, next)}
          onRemove={remove}
          className="flex-1"
        />
      ) : (
        <RuleGroupView group={node} path={path} onRemove={remove} />
      )}
    </div>
  );
}

/**
 * For a value that only had something typed into it: -1 for a plain value, else the index of the item condition typed
 * into. Null when item conditions were added, removed or re-picked.
 */
function typedItemCondition(previous: unknown, next: unknown): number | null {
  if (!isElementRuleGroup(previous) || !isElementRuleGroup(next)) return -1;
  const sameShape =
    previous.operator === next.operator &&
    previous.conditions.length === next.conditions.length &&
    previous.conditions.every(
      (rule, i) => rule.field === next.conditions[i]?.field && rule.operator === next.conditions[i]?.operator,
    );
  if (!sameShape) return null;
  const changed = next.conditions.findIndex((rule, i) => rule !== previous.conditions[i]);
  return changed < 0 ? null : changed;
}
