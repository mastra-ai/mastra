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

/**
 * Converts a boolean value to a string for the select
 */
const booleanToString = (value: unknown): string => {
  if (value === true) return 'true';
  if (value === false) return 'false';
  return '';
};

type BaseInputProps = {
  value: unknown;
  onChange: (value: unknown) => void;
  placeholder?: string;
  className?: string;
};

const BooleanValueInput: React.FC<BaseInputProps> = ({ value, onChange, className }) => {
  const handleChange = (newValue: string | null) => {
    onChange(newValue === 'true');
  };

  return (
    <Select value={booleanToString(value)} onValueChange={handleChange}>
      <SelectTrigger size="sm" aria-label="Value" className={cn('w-fit', className)}>
        <SelectValue placeholder="Select value" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="true">true</SelectItem>
        <SelectItem value="false">false</SelectItem>
      </SelectContent>
    </Select>
  );
};

// Every fraction digit is kept, so the field shows the number the rule compares against. Grouping stays on, so a
// pasted "1,000" reads as a thousand instead of stopping at the comma.
const NUMBER_FORMAT: Intl.NumberFormatOptions = { maximumFractionDigits: 20 };

/** The number a value's text reads as, so a number saved as a string (the field's type changed later) still shows. */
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
 * - "in" and "not_in": Comma-separated values (parsed as array)
 * - Boolean fields: Select dropdown with true/false
 * - Number fields: Number input
 * - Other: Text input
 */
export const RuleValueInput: React.FC<RuleValueInputProps> = ({
  value,
  onChange,
  operator,
  fieldType,
  placeholder,
  className,
}) => {
  const isArrayOperator = operator === 'in' || operator === 'not_in';

  // Array operators always use text input for comma-separated values
  if (isArrayOperator) {
    return <ArrayValueInput value={value} onChange={onChange} placeholder={placeholder} className={className} />;
  }

  // Boolean fields use Select dropdown
  if (fieldType === 'boolean') {
    return <BooleanValueInput value={value} onChange={onChange} placeholder={placeholder} className={className} />;
  }

  // Number fields use number input
  if (fieldType === 'number' || fieldType === 'integer') {
    return <NumberValueInput value={value} onChange={onChange} placeholder={placeholder} className={className} />;
  }

  // Default to text input
  return <TextValueInput value={value} onChange={onChange} placeholder={placeholder} className={className} />;
};
