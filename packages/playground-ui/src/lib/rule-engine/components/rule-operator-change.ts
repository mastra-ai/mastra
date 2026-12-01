import type { ConditionOperator, ElementRule, ElementRuleGroup, Rule } from '../types';
import { getPropertyType } from './schema-utils';
import type { JsonSchemaProperty } from './types';

const isListOperator = (operator: ConditionOperator) => operator === 'in' || operator === 'not_in';
export const isQuantifier = (operator: ConditionOperator) => operator === 'some' || operator === 'every';

export const isElementRuleGroup = (value: unknown): value is ElementRuleGroup =>
  typeof value === 'object' && value !== null && 'conditions' in value && Array.isArray(value.conditions);

/** An empty condition on an item. Items that are arrays themselves take `contains`, since they can't equal a value. */
export const createDefaultItemCondition = (items: JsonSchemaProperty | undefined): ElementRule => ({
  field: '',
  operator: items && getPropertyType(items) === 'array' ? 'contains' : 'equals',
  value: '',
});

/** What `some` and `every` start with: one empty condition on each item. */
export const createDefaultElementRuleGroup = (items: JsonSchemaProperty | undefined): ElementRuleGroup => ({
  operator: 'AND',
  conditions: [createDefaultItemCondition(items)],
});

/**
 * The rule with a new operator, its value reshaped to fit: a list for `in`, item conditions for `some`. `items` is the
 * schema of the array's items, which picks the operator new item conditions start with.
 */
export function withOperator(rule: Rule, operator: ConditionOperator, items?: JsonSchemaProperty): Rule {
  if (operator === 'exists' || operator === 'not_exists') return { ...rule, operator, value: undefined };

  if (isQuantifier(operator)) {
    return {
      ...rule,
      operator,
      value: isElementRuleGroup(rule.value) ? rule.value : createDefaultElementRuleGroup(items),
    };
  }
  // Item conditions mean nothing to a single-value operator.
  const value = isElementRuleGroup(rule.value) ? undefined : rule.value;

  if (isListOperator(operator) && !isListOperator(rule.operator)) {
    return { ...rule, operator, value: value !== undefined ? [value] : [] };
  }
  if (!isListOperator(operator) && isListOperator(rule.operator)) {
    return { ...rule, operator, value: Array.isArray(value) ? value[0] : value };
  }
  return { ...rule, operator, value };
}
