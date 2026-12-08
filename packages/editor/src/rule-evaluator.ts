/**
 * RuleEvaluator: Evaluates recursive RuleGroup conditions against a context object.
 *
 * Supports:
 *   - Leaf rules with operators: equals, not_equals, contains, not_contains,
 *     greater_than, less_than, greater_than_or_equal, less_than_or_equal,
 *     in, not_in, exists, not_exists
 *   - Array rules: some, every, which test each element of an array field against an
 *     element group whose fields are paths inside the element
 *   - Recursive AND / OR grouping via RuleGroup
 */

import type { ElementRule, ElementRuleGroup, Rule, RuleGroup } from '@mastra/core/storage';

/**
 * Resolves a dot-notation path against a context object. An empty path is the context itself,
 * so element rules can test array elements that are plain values.
 */
function resolvePath(context: unknown, path: string): unknown {
  if (path === '') return context;
  const segments = path.split('.');
  let current: unknown = context;

  for (const segment of segments) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }

  return current;
}

/**
 * Evaluates a single leaf rule against a context object.
 */
function evaluateRule(rule: Rule, context: unknown): boolean {
  const fieldValue = resolvePath(context, rule.field);

  switch (rule.operator) {
    case 'equals':
      return fieldValue === rule.value;

    case 'not_equals':
      return fieldValue !== rule.value;

    case 'contains': {
      if (typeof fieldValue === 'string' && typeof rule.value === 'string') {
        return fieldValue.includes(rule.value);
      }
      if (Array.isArray(fieldValue)) {
        return fieldValue.includes(rule.value);
      }
      return false;
    }

    case 'not_contains': {
      if (typeof fieldValue === 'string' && typeof rule.value === 'string') {
        return !fieldValue.includes(rule.value);
      }
      if (Array.isArray(fieldValue)) {
        return !fieldValue.includes(rule.value);
      }
      return true;
    }

    case 'greater_than':
      return typeof fieldValue === 'number' && typeof rule.value === 'number' && fieldValue > rule.value;

    case 'less_than':
      return typeof fieldValue === 'number' && typeof rule.value === 'number' && fieldValue < rule.value;

    case 'greater_than_or_equal':
      return typeof fieldValue === 'number' && typeof rule.value === 'number' && fieldValue >= rule.value;

    case 'less_than_or_equal':
      return typeof fieldValue === 'number' && typeof rule.value === 'number' && fieldValue <= rule.value;

    case 'in':
      return Array.isArray(rule.value) && rule.value.includes(fieldValue);

    case 'not_in':
      return Array.isArray(rule.value) && !rule.value.includes(fieldValue);

    case 'exists':
      return fieldValue !== undefined && fieldValue !== null;

    case 'not_exists':
      return fieldValue === undefined || fieldValue === null;

    // A field that isn't an array fails both; an empty array fails `some` and passes `every`.
    case 'some':
    case 'every': {
      const elementGroup = rule.value;
      if (!Array.isArray(fieldValue) || !isElementRuleGroup(elementGroup)) return false;
      const matches = (element: unknown) => evaluateElementGroup(elementGroup, element);
      return rule.operator === 'some' ? fieldValue.some(matches) : fieldValue.every(matches);
    }

    default:
      return false;
  }
}

function isElementRuleGroup(value: unknown): value is ElementRuleGroup {
  if (typeof value !== 'object' || value === null) return false;
  const { operator, conditions } = value as Partial<ElementRuleGroup>;
  return (operator === 'AND' || operator === 'OR') && Array.isArray(conditions);
}

/**
 * Stored rules don't always pass the server schema, so an element condition that is not a plain
 * leaf (a nested group, `some` or `every`, or not an object at all) fails instead of throwing.
 */
function isElementRule(condition: unknown): condition is ElementRule {
  if (typeof condition !== 'object' || condition === null || 'conditions' in condition) return false;
  const { field, operator } = condition as Partial<Rule>;
  return typeof field === 'string' && typeof operator === 'string' && operator !== 'some' && operator !== 'every';
}

function evaluateElementGroup(group: ElementRuleGroup, element: unknown): boolean {
  // Empty conditions = always true (no constraints)
  if (group.conditions.length === 0) return true;
  const matches = (condition: unknown) => isElementRule(condition) && evaluateRule(condition, element);
  return group.operator === 'AND' ? group.conditions.every(matches) : group.conditions.some(matches);
}

function evaluateGroup(group: RuleGroup, context: unknown): boolean {
  if (group.conditions.length === 0) {
    // Empty conditions = always true (no constraints)
    return true;
  }

  const results = group.conditions.map(condition => {
    if ('conditions' in condition) {
      // Nested RuleGroup
      return evaluateGroup(condition, context);
    }
    // Leaf Rule
    return evaluateRule(condition, context);
  });

  if (group.operator === 'AND') {
    return results.every(Boolean);
  }

  // OR
  return results.some(Boolean);
}

/**
 * Evaluates a RuleGroup (which may contain nested RuleGroups) against a context object.
 *
 * @param ruleGroup - The rule group to evaluate (AND/OR with nested conditions)
 * @param context - The context object to evaluate against
 * @returns true if the rule group passes, false otherwise
 */
export function evaluateRuleGroup(ruleGroup: RuleGroup, context: Record<string, unknown>): boolean {
  return evaluateGroup(ruleGroup, context);
}
