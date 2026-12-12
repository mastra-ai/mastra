import * as React from 'react';

import type { ConditionOperator } from '../types';

import { RuleElementGroup } from './rule-element-group';
import { RuleFieldSelect } from './rule-field-select';
import { createDefaultElementRuleGroup, isElementRuleGroup, isQuantifier, withOperator } from './rule-operator-change';
import { RuleOperatorSelect } from './rule-operator-select';
import { RuleValueInput } from './rule-value-input';
import { getFieldOptionAtPath } from './schema-utils';
import type { RuleRowProps } from './types';
import { ARRAY_FIELD_OPERATORS, WHOLE_ARRAY_OPERATORS } from './types';

import { Button } from '@/ds/components/Button';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { cn } from '@/lib/utils';

const PRIMITIVE_TYPES = new Set(['string', 'number', 'boolean', 'integer']);

/**
 * A single rule row with field selector, operator selector, and value input. On an array field, `some` and `every`
 * add the conditions each item is tested against below the row.
 */
export const RuleRow: React.FC<RuleRowProps> = ({ schema, rule, onChange, onRemove, className }) => {
  const field = React.useMemo(() => getFieldOptionAtPath(schema, rule.field), [schema, rule.field]);
  const fieldType = field?.type;

  const isPrimitive = fieldType !== undefined && PRIMITIVE_TYPES.has(fieldType);
  const isArray = fieldType === 'array';
  const isExistenceOperator = rule.operator === 'exists' || rule.operator === 'not_exists';

  // Show operator + value for primitive types, or for array types (restricted to the operators that work on arrays)
  const showComparator = isPrimitive || isArray;
  const showValueInput =
    !isExistenceOperator && (isPrimitive || (isArray && WHOLE_ARRAY_OPERATORS.includes(rule.operator)));
  const elementGroup =
    isArray && isQuantifier(rule.operator) && isElementRuleGroup(rule.value) ? rule.value : undefined;

  const handleFieldChange = React.useCallback(
    (nextField: string) => {
      const next = getFieldOptionAtPath(schema, nextField);
      const nextIsArray = next?.type === 'array';
      if (nextIsArray) {
        // Item conditions name fields of the old array's items, so another array starts them over.
        if (isQuantifier(rule.operator)) {
          onChange({ ...rule, field: nextField, value: createDefaultElementRuleGroup(next.items) });
        } else if (ARRAY_FIELD_OPERATORS.includes(rule.operator)) {
          onChange({ ...rule, field: nextField });
        } else {
          onChange(withOperator({ ...rule, field: nextField }, 'some', next.items));
        }
        return;
      }
      onChange(
        isQuantifier(rule.operator)
          ? withOperator({ ...rule, field: nextField }, 'equals')
          : { ...rule, field: nextField },
      );
    },
    [schema, rule, onChange],
  );

  const handleOperatorChange = React.useCallback(
    (operator: ConditionOperator) => onChange(withOperator(rule, operator, field?.items)),
    [rule, onChange, field],
  );

  const handleValueChange = React.useCallback(
    (value: unknown) => {
      onChange({ ...rule, value });
    },
    [rule, onChange],
  );

  return (
    <div className={cn('flex min-w-0 flex-col gap-2', className)}>
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <RuleFieldSelect schema={schema} value={rule.field} onChange={handleFieldChange} />

          {showComparator && (
            <>
              <RuleOperatorSelect
                value={rule.operator}
                onChange={handleOperatorChange}
                operators={isArray ? ARRAY_FIELD_OPERATORS : undefined}
              />

              {showValueInput && (
                <RuleValueInput
                  value={rule.value}
                  onChange={handleValueChange}
                  operator={rule.operator}
                  fieldType={fieldType}
                  options={field?.enum}
                />
              )}
            </>
          )}
        </div>

        <Button
          type="button"
          onClick={onRemove}
          tooltip="Remove rule"
          size="icon-sm"
          variant="ghost"
          className="shrink-0"
        >
          <TrashIcon />
        </Button>
      </div>

      {elementGroup && <RuleElementGroup items={field?.items} group={elementGroup} onChange={handleValueChange} />}
    </div>
  );
};
