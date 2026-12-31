import type { Rule, RuleGroup, RuleGroupDepth1, RuleGroupDepth2 } from '../types';

/** A rule or a group at any depth. The depth-typed `RuleGroup` only matters at the edges, so the tree works on this. */
export type RuleNode = Rule | RuleTreeGroup;
export type RuleTreeGroup = { operator: RuleGroup['operator']; conditions: RuleNode[] };
/** Indexes from the root group down to a node. `[]` is the root. */
export type RulePath = readonly number[];

/** Groups nest three levels at most, the root counting as one, because `RuleGroup` can't hold a deeper tree. */
export const MAX_RULE_DEPTH = 3;

export const isRule = (node: RuleNode): node is Rule => 'field' in node;

/** A node's position as text, for DOM attributes and keys: `[1, 0]` is "1.0". */
export const pathKey = (path: RulePath) => path.join('.');

const TOO_DEEP = `Rule groups nest at most ${MAX_RULE_DEPTH} levels deep.`;

function toDepth2(group: RuleTreeGroup): RuleGroupDepth2 {
  const conditions = group.conditions.map(child => {
    if (!isRule(child)) throw new Error(TOO_DEEP);
    return child;
  });
  return { operator: group.operator, conditions };
}

function toDepth1(group: RuleTreeGroup): RuleGroupDepth1 {
  const conditions = group.conditions.map(child => (isRule(child) ? child : toDepth2(child)));
  return { operator: group.operator, conditions };
}

/** Back to the depth-typed rule. Edits never nest past `MAX_RULE_DEPTH`, so this only throws on a broken caller. */
function toRuleGroup(group: RuleTreeGroup): RuleGroup {
  const conditions = group.conditions.map(child => (isRule(child) ? child : toDepth1(child)));
  return { operator: group.operator, conditions };
}

/** Where `node` sits in `root`, matched by identity: the tree edits here reuse untouched nodes, so a moved node keeps
 * its object until the caller stores the result. */
export function findPath(root: RuleTreeGroup, node: RuleNode): RulePath | undefined {
  for (const [index, child] of root.conditions.entries()) {
    if (child === node) return [index];
    const inner = isRule(child) ? undefined : findPath(child, node);
    if (inner) return [index, ...inner];
  }
  return undefined;
}

/** How many rules a group holds, at every depth. */
export function countRules(node: RuleNode): number {
  return isRule(node) ? 1 : node.conditions.reduce((count, child) => count + countRules(child), 0);
}

export function getNode(root: RuleGroup, path: RulePath): RuleNode | undefined {
  let node: RuleNode | undefined = root;
  for (const index of path) {
    if (!node || isRule(node)) return undefined;
    node = node.conditions[index];
  }
  return node;
}

/** How many group levels a node holds: 0 for a rule, 1 for a group of rules. */
export function nodeHeight(node: RuleNode): number {
  if (isRule(node)) return 0;
  return 1 + Math.max(0, ...node.conditions.map(nodeHeight));
}

function updateGroup(
  group: RuleTreeGroup,
  path: RulePath,
  update: (conditions: RuleNode[]) => RuleNode[],
): RuleTreeGroup {
  if (path.length === 0) return { ...group, conditions: update(group.conditions) };
  const [index, ...rest] = path;
  return {
    ...group,
    conditions: group.conditions.map((child, i) =>
      i === index && !isRule(child) ? updateGroup(child, rest, update) : child,
    ),
  };
}

/** Drops nested groups left with no conditions, since an empty group matches nothing a person meant. */
function pruneEmpty(group: RuleTreeGroup): RuleTreeGroup {
  const conditions = group.conditions
    .map(child => (isRule(child) ? child : pruneEmpty(child)))
    .filter(child => isRule(child) || child.conditions.length > 0);
  const changed = conditions.length !== group.conditions.length || conditions.some((c, i) => c !== group.conditions[i]);
  return changed ? { ...group, conditions } : group;
}

const parentOf = (path: RulePath) => path.slice(0, -1);
const indexOf = (path: RulePath) => path[path.length - 1] ?? 0;

export function replaceNode(root: RuleGroup, path: RulePath, node: RuleNode): RuleGroup {
  if (path.length === 0) return isRule(node) ? root : toRuleGroup(node);
  return toRuleGroup(
    updateGroup(root, parentOf(path), conditions => conditions.map((c, i) => (i === indexOf(path) ? node : c))),
  );
}

export function setGroupOperator(root: RuleGroup, groupPath: RulePath, operator: RuleGroup['operator']): RuleGroup {
  const group = getNode(root, groupPath);
  if (!group || isRule(group)) return root;
  return replaceNode(root, groupPath, { ...group, operator });
}

export function insertNode(root: RuleGroup, groupPath: RulePath, index: number, node: RuleNode): RuleGroup {
  return toRuleGroup(updateGroup(root, groupPath, conditions => conditions.toSpliced(index, 0, node)));
}

export function removeNode(root: RuleGroup, path: RulePath): RuleGroup {
  const removed = updateGroup(root, parentOf(path), conditions => conditions.toSpliced(indexOf(path), 1));
  return toRuleGroup(pruneEmpty(removed));
}

export function duplicateNode(root: RuleGroup, path: RulePath): RuleGroup {
  const node = getNode(root, path);
  if (!node || path.length === 0) return root;
  return insertNode(root, parentOf(path), indexOf(path) + 1, structuredClone(node));
}

/** Whether a node at `path` may move into the group at `groupPath`: not into itself, and within `maxDepth`. */
export function canMoveInto(root: RuleGroup, path: RulePath, groupPath: RulePath, maxDepth: number): boolean {
  const node = getNode(root, path);
  const group = getNode(root, groupPath);
  if (!node || !group || isRule(group) || path.length === 0) return false;
  const insideItself = groupPath.length >= path.length && path.every((v, i) => v === groupPath[i]);
  // A group at path length d sits at depth d; the root is depth 0 and the deepest group is `maxDepth - 1`.
  return !insideItself && groupPath.length + nodeHeight(node) <= maxDepth - 1;
}

/**
 * Moves the node at `path` to position `index` of the group at `groupPath`, both read before the move. Returns the
 * tree and where the node landed, or `undefined` when the move isn't allowed or changes nothing.
 */
export function moveNode(
  root: RuleGroup,
  path: RulePath,
  groupPath: RulePath,
  index: number,
  maxDepth: number,
): { root: RuleGroup; path: RulePath } | undefined {
  const node = getNode(root, path);
  if (!node || !canMoveInto(root, path, groupPath, maxDepth)) return undefined;
  const from = parentOf(path);
  const fromIndex = indexOf(path);
  const sameGroup = from.length === groupPath.length && from.every((v, i) => v === groupPath[i]);
  if (sameGroup && (index === fromIndex || index === fromIndex + 1)) return undefined;

  // Taking the node out shifts every later sibling up one, including an ancestor of the target group, or the
  // target slot itself.
  const target = [...groupPath];
  const shifted = from.length < target.length && from.every((v, i) => v === target[i]);
  if (shifted && (target[from.length] ?? 0) > fromIndex) target[from.length] = (target[from.length] ?? 0) - 1;
  const at = sameGroup && index > fromIndex ? index - 1 : index;

  const withoutNode = updateGroup(root, from, conditions => conditions.toSpliced(fromIndex, 1));
  const moved = pruneEmpty(updateGroup(withoutNode, target, conditions => conditions.toSpliced(at, 0, node)));
  // Found before `toRuleGroup` rebuilds every group, while the moved node is still the same object. Dropping an
  // emptied group can shift it, so the path is looked up rather than computed.
  const landed = findPath(moved, node);
  return landed && { root: toRuleGroup(moved), path: landed };
}

/**
 * Where focus goes once the node at `path` is removed: the node that took its place, else the one before it, else
 * the same search one group up. `undefined` when no condition is left.
 */
export function pathAfterRemoval(root: RuleGroup, path: RulePath): RulePath | undefined {
  let current = path;
  while (current.length > 0) {
    const parentPath = parentOf(current);
    const parent = getNode(root, parentPath);
    if (parent && !isRule(parent) && parent.conditions.length > 0) {
      return [...parentPath, Math.min(indexOf(current), parent.conditions.length - 1)];
    }
    current = parentPath;
  }
  return undefined;
}
