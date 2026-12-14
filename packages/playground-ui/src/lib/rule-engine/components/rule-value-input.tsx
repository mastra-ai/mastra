import { Select as BaseSelect } from '@base-ui/react/select';
import * as React from 'react';

import type { RuleValueInputProps } from './types';
import { Input } from '@/ds/components/Input/input';
import { InputNumber, InputNumberGroup, InputNumberInput } from '@/ds/components/InputNumber/input-number';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select/select';
import { cn } from '@/lib/utils';

/**
 * Parses a string value to the appropriate type
 */
const parseValue = (stringValue: string): unknown => {
  const trimmed = stringValue.trim();

  // Empty string
  if (trimmed === '') return '';

  // Boolean
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;

  // Null
  if (trimmed === 'null') return null;

  // Reject special number strings - keep as strings
  const lowerTrimmed = trimmed.toLowerCase();
  if (lowerTrimmed === 'infinity' || lowerTrimmed === '-infinity' || lowerTrimmed === 'nan') {
    return trimmed;
  }

  // Number
  const num = Number(trimmed);
  if (!Number.isNaN(num)) return num;

  // String (default)
  return stringValue;
};

/**
 * Parses a comma-separated string into an array of values
 */
const parseArrayValue = (stringValue: string): unknown[] => {
  if (stringValue.trim() === '') return [];

  return stringValue.split(',').map(item => parseValue(item.trim()));
};

/**
 * Converts a value to a display string
 */
const valueToString = (value: unknown): string => {
  if (value === null) return 'null';
  if (value === undefined) return '';
  if (Array.isArray(value)) return value.map(valueToString).join(', ');
  return String(value);
};

type BaseInputProps = {
  value: unknown;
  onChange: (value: unknown) => void;
  placeholder?: string;
  className?: string;
};

type Option = string | number | boolean | null;

function isOption(value: unknown): value is Option {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function FixedValueInput({
  value,
  onChange,
  className,
  options,
  multiple,
}: BaseInputProps & {
  options: Option[];
  multiple: boolean;
}) {
  const byKey = new Map(options.map(option => [JSON.stringify(option), option]));
  const selected = (Array.isArray(value) ? value : [value])
    .filter(isOption)
    .filter(option => multiple || option !== '' || options.includes(option))
    .map(option => {
      const key = JSON.stringify(option);
      if (!byKey.has(key)) byKey.set(key, option);
      return key;
    });
  const items = [...byKey].map(([key, option]) => ({
    value: key,
    label: `${typeof option === 'string' && byKey.has(String(option)) ? key : String(option)}${selected.includes(key) && !options.includes(option) ? ' (unavailable)' : ''}`,
  }));
  const contents = (
    <>
      <SelectTrigger size="sm" aria-label={multiple ? 'Values' : 'Value'} className={cn('w-48 max-w-full', className)}>
        <SelectValue placeholder={multiple ? 'Select values' : 'Select value'} />
      </SelectTrigger>
      <SelectContent>
        {items.map(item => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </>
  );
  if (multiple) {
    return (
      <BaseSelect.Root<string, true>
        multiple
        value={selected}
        items={items}
        onValueChange={keys => onChange(keys.map(key => byKey.get(key)))}
      >
        {contents}
      </BaseSelect.Root>
    );
  }
  return (
    <Select
      value={selected[0] ?? null}
      items={items}
      onValueChange={key => onChange(key === null ? undefined : byKey.get(key))}
    >
      {contents}
    </Select>
  );
}

const NUMBER_FORMAT: Intl.NumberFormatOptions = { maximumFractionDigits: 20 };

const toNumber = (text: string): number | null => {
  if (text.trim() === '') return null;
  const num = Number(text);
  return Number.isFinite(num) ? num : null;
};

const NumberValueInput: React.FC<BaseInputProps> = ({ value, onChange, placeholder, className }) => {
  const handleChange = (next: number | null) => {
    onChange(next ?? '');
  };

  return (
    <InputNumber
      value={toNumber(valueToString(value))}
      onValueChange={handleChange}
      format={NUMBER_FORMAT}
      className={cn('w-40 max-w-full', className)}
    >
      <InputNumberGroup size="sm">
        <InputNumberInput aria-label="Value" placeholder={placeholder || 'Enter number'} />
      </InputNumberGroup>
    </InputNumber>
  );
};

const TextValueInput: React.FC<BaseInputProps> = ({ value, onChange, placeholder, className }) => {
  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    onChange(parseValue(e.target.value));
  };

  return (
    <Input
      value={valueToString(value)}
      onChange={handleChange}
      placeholder={placeholder || 'Enter value'}
      aria-label="Value"
      className={cn('w-40 max-w-full', className)}
      size="sm"
    />
  );
};

/**
 * Array value input (for "in" and "not_in" operators)
 */
const ArrayValueInput: React.FC<BaseInputProps> = ({ value, onChange, placeholder, className }) => {
  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    onChange(parseArrayValue(e.target.value));
  };

  return (
    <Input
      value={valueToString(value)}
      onChange={handleChange}
      placeholder={placeholder || 'Enter values (comma-separated)'}
      aria-label="Values"
      className={cn('w-56 max-w-full', className)}
      size="sm"
    />
  );
};

/**
 * Input component for entering rule values
 * Supports different modes based on the operator and field type:
 * - Enum and boolean fields: Single or multiple selection, depending on the operator
 * - Open-ended "in" and "not_in": Comma-separated values (parsed as array)
 * - Number fields: Number input
 * - Other: Text input
 */
export const RuleValueInput: React.FC<RuleValueInputProps> = ({
  value,
  onChange,
  operator,
  fieldType,
  options,
  placeholder,
  className,
}) => {
  const isArrayOperator = operator === 'in' || operator === 'not_in';

  const fixedOptions = options?.filter(isOption) ?? (fieldType === 'boolean' ? [true, false] : []);
  if (fixedOptions.length > 0 && (isArrayOperator || operator === 'equals' || operator === 'not_equals')) {
    return (
      <FixedValueInput
        value={value}
        onChange={onChange}
        className={className}
        options={fixedOptions}
        multiple={isArrayOperator}
      />
    );
  }

  if (isArrayOperator) {
    return <ArrayValueInput value={value} onChange={onChange} placeholder={placeholder} className={className} />;
  }

  // Number fields use number input
  if (fieldType === 'number' || fieldType === 'integer') {
    return <NumberValueInput value={value} onChange={onChange} placeholder={placeholder} className={className} />;
  }

  // Default to text input
  return <TextValueInput value={value} onChange={onChange} placeholder={placeholder} className={className} />;
};
