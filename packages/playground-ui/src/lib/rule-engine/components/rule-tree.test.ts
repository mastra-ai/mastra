import { describe, expect, it } from 'vitest';

import type { Rule, RuleGroup } from '../types';
import { duplicateNode, getNode, moveNode, nodeId, pathAfterRemoval, removeNode, replaceNode } from './rule-tree';

const plan: Rule = { field: 'plan', operator: 'equals', value: 'pro' };
const seats: Rule = { field: 'seats', operator: 'greater_than', value: 5 };
const region: Rule = { field: 'region', operator: 'equals', value: 'eu' };

function nodeAt(root: RuleGroup, path: number[]) {
  const node = getNode(root, path);
  if (!node) throw new Error(`No node at ${path.join('.')}`);
  return node;
}

describe('rule tree', () => {
  it('drops a nested group once its last rule is removed, and focus lands on the rule before it', () => {
    const root: RuleGroup = { operator: 'AND', conditions: [plan, { operator: 'OR', conditions: [seats] }] };

    const next = removeNode(root, [1, 0]);

    expect(next).toEqual({ operator: 'AND', conditions: [plan] });
    expect(pathAfterRemoval(next, [1, 0])).toEqual([0]);
    expect(pathAfterRemoval(removeNode(next, [0]), [0])).toBeUndefined();
  });

  it('keeps a row’s id through edits and reorders, and gives a duplicate its own', () => {
    const root: RuleGroup = { operator: 'AND', conditions: [plan, seats] };
    const planId = nodeId(plan);

    const edited = replaceNode(root, [0], { ...plan, value: 'team' });
    const reordered = moveNode(edited, [0], [], 2, 3);
    if (!reordered) throw new Error('Moving the first rule below the second should change the order');
    const copied = duplicateNode(reordered, [1]);

    expect(nodeId(nodeAt(reordered, [1]))).toBe(planId);
    expect(getNode(copied, [2])).toEqual({ ...plan, value: 'team' });
    expect(nodeId(nodeAt(copied, [2]))).not.toBe(planId);
  });

  it('drags a rule into a later group, out of one it empties, and never into itself or past the depth limit', () => {
    const root: RuleGroup = {
      operator: 'AND',
      conditions: [plan, { operator: 'OR', conditions: [seats] }, { operator: 'OR', conditions: [region] }],
    };

    // Removing `plan` shifts both groups up; it still lands first in what was the group at index 2.
    expect(moveNode(root, [0], [2], 0, 3)).toEqual({
      operator: 'AND',
      conditions: [
        { operator: 'OR', conditions: [seats] },
        { operator: 'OR', conditions: [plan, region] },
      ],
    });
    // `seats` leaves its group empty, so the group drops out and the rule takes the slot asked for.
    expect(moveNode(root, [1, 0], [], 3, 3)).toEqual({
      operator: 'AND',
      conditions: [plan, { operator: 'OR', conditions: [region] }, seats],
    });
    // Same slot it already has, a group into itself, and a two-level group one level down: nothing to do.
    expect(moveNode(root, [0], [], 1, 3)).toBeUndefined();
    expect(moveNode(root, [1], [1], 0, 3)).toBeUndefined();
    const twoLevels: RuleGroup = {
      operator: 'AND',
      conditions: [
        plan,
        { operator: 'OR', conditions: [{ operator: 'AND', conditions: [seats] }] },
        { operator: 'OR', conditions: [region] },
      ],
    };
    expect(moveNode(twoLevels, [1], [2], 0, 3)).toBeUndefined();
  });
});
