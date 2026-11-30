import type { ConditionOperator, ElementRuleGroup, Rule } from '../types';

const isListOperator = (operator: ConditionOperator) => operator === 'in' || operator === 'not_in';
export const isQuantifier = (operator: ConditionOperator) => operator === 'some' || operator === 'every';

export const isElementRuleGroup = (value: unknown): value is ElementRuleGroup =>
  typeof value === 'object' && value !== null && 'conditions' in value && Array.isArray(value.conditions);

/** What `some` and `every` start with: one empty condition on each item. */
export const createDefaultElementRuleGroup = (): ElementRuleGroup => ({
  operator: 'AND',
  conditions: [{ field: '', operator: 'equals', value: '' }],
});

/** The rule with a new operator, its value reshaped to fit: a list for `in`, item conditions for `some`. */
export function withOperator(rule: Rule, operator: ConditionOperator): Rule {
  if (operator === 'exists' || operator === 'not_exists') return { ...rule, operator, value: undefined };

  if (isQuantifier(operator)) {
    return { ...rule, operator, value: isElementRuleGroup(rule.value) ? rule.value : createDefaultElementRuleGroup() };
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
