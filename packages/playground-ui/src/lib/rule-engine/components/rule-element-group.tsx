import type { ElementRule, ElementRuleGroup, Rule } from '../types';

import { RuleConnector } from './rule-connector';
import { RuleFieldSelect } from './rule-field-select';
import { createDefaultItemCondition, withOperator } from './rule-operator-change';
import { RuleOperatorSelect } from './rule-operator-select';
import { RuleValueInput } from './rule-value-input';
import { getFieldOptionAtPath, getPropertyType } from './schema-utils';
import type { JsonSchema, JsonSchemaProperty } from './types';
import { OPERATORS, WHOLE_ARRAY_OPERATORS } from './types';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { SettingsContainer } from '@/ds/new/settings/settings-container';

const PRIMITIVE_TYPES = new Set(['string', 'number', 'boolean', 'integer']);

/**
 * The conditions `some` and `every` test each item of an array against. Items with properties get a field picker;
 * plain items (strings, numbers) are compared themselves, under the empty field.
 */
export function RuleElementGroup({
  items,
  group,
  onChange,
}: {
  items: JsonSchemaProperty | undefined;
  group: ElementRuleGroup;
  onChange: (group: ElementRuleGroup) => void;
}) {
  const itemType = items ? getPropertyType(items) : undefined;
  // Items with no declared properties get the editable "item" row; an empty field picker would leave nothing to pick.
  const hasProperties = itemType === 'object' && Object.keys(items?.properties ?? {}).length > 0;
  const itemSchema: JsonSchema | undefined = hasProperties
    ? { type: 'object', properties: items?.properties }
    : undefined;

  const replace = (index: number, rule: Rule) => {
    const next = toElementRule(rule);
    onChange({ ...group, conditions: group.conditions.map((condition, i) => (i === index ? next : condition)) });
  };

  return (
    <SettingsContainer role="group" aria-label="Item conditions" className="flex-1">
      {group.conditions.map((condition, index) => (
        <div key={index} className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start">
          <RuleConnector
            index={index}
            operator={group.operator}
            onChange={operator => onChange({ ...group, operator })}
          />
          <ElementRuleRow
            itemSchema={itemSchema}
            itemOptions={items?.enum}
            // Items of unknown type, or objects without properties, are compared as strings so the condition can be edited.
            itemType={itemType === undefined || itemType === 'object' ? 'string' : itemType}
            rule={condition}
            onChange={rule => replace(index, rule)}
            onRemove={() => onChange({ ...group, conditions: group.conditions.filter((_, i) => i !== index) })}
          />
        </div>
      ))}

      <div className="flex flex-wrap items-center gap-1">
        <Button
          type="button"
          onClick={() => onChange({ ...group, conditions: [...group.conditions, createDefaultItemCondition(items)] })}
          variant="ghost"
          size="sm"
          icon={<IconPlusMedium />}
        >
          Add item condition
        </Button>
      </div>
    </SettingsContainer>
  );
}

function ElementRuleRow({
  itemSchema,
  itemOptions,
  itemType,
  rule,
  onChange,
  onRemove,
}: {
  itemSchema: JsonSchema | undefined;
  itemOptions: unknown[] | undefined;
  itemType: string | undefined;
  rule: Rule;
  onChange: (rule: Rule) => void;
  onRemove: () => void;
}) {
  const field = itemSchema ? getFieldOptionAtPath(itemSchema, rule.field) : undefined;
  const fieldType = itemSchema ? field?.type : itemType;
  const isPrimitive = fieldType !== undefined && PRIMITIVE_TYPES.has(fieldType);
  const isArray = fieldType === 'array';
  const showValueInput =
    rule.operator !== 'exists' &&
    rule.operator !== 'not_exists' &&
    (isPrimitive || (isArray && WHOLE_ARRAY_OPERATORS.includes(rule.operator)));

  const changeField = (field: string) => {
    const next = { ...rule, field };
    // An array property only takes whole-array operators, so a comparison like `greater_than 5` can't carry over to it.
    const toArray = itemSchema && getFieldOptionAtPath(itemSchema, field)?.type === 'array';
    onChange(
      toArray && !WHOLE_ARRAY_OPERATORS.includes(rule.operator)
        ? withOperator({ ...next, value: '' }, 'contains')
        : next,
    );
  };

  return (
    <div className="flex min-w-0 flex-1 items-start justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {itemSchema ? (
          <RuleFieldSelect schema={itemSchema} value={rule.field} onChange={changeField} />
        ) : (
          <span className="flex h-control-sm items-center">
            <Txt as="span" variant="body-sm" tone="muted">
              item
            </Txt>
          </span>
        )}

        {(isPrimitive || isArray) && (
          <>
            <RuleOperatorSelect
              value={rule.operator}
              onChange={operator => onChange(withOperator(rule, operator))}
              operators={isArray ? WHOLE_ARRAY_OPERATORS : OPERATORS}
            />
            {showValueInput && (
              <RuleValueInput
                value={rule.value}
                onChange={value => onChange({ ...rule, value })}
                operator={rule.operator}
                fieldType={fieldType}
                options={itemSchema ? field?.enum : itemOptions}
              />
            )}
          </>
        )}
      </div>

      <Button
        type="button"
        onClick={onRemove}
        tooltip="Remove item condition"
        size="icon-sm"
        variant="ghost"
        className="shrink-0"
      >
        <TrashIcon />
      </Button>
    </div>
  );
}

/** Item conditions are leaves: the row never offers `some` or `every`, and if one arrives it falls back to `equals`. */
function toElementRule(rule: Rule): ElementRule {
  const { operator } = rule;
  if (operator === 'some' || operator === 'every') return { field: rule.field, operator: 'equals', value: '' };
  return { ...rule, operator };
}
