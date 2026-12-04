import * as React from 'react';

import { getFieldOptionsFromSchema, getFieldOptionAtPath, getChildFieldOptions, parseFieldPath } from './schema-utils';
import type { FieldOption, RuleFieldSelectProps } from './types';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select/select';
import { Txt } from '@/ds/components/Txt';
import { Icon } from '@/ds/icons';
import { IconCodeBrackets } from '@/ds/icons/central/IconCodeBrackets';
import { IconFontStyle } from '@/ds/icons/central/IconFontStyle';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';
import { IconListBullets } from '@/ds/icons/central/IconListBullets';
import { IconToggle } from '@/ds/icons/central/IconToggle';
import { cn } from '@/lib/utils';

/**
 * Get icon for a field type
 */
const getFieldTypeIcon = (type: string): React.ReactNode => {
  switch (type) {
    case 'object':
      return <IconCodeBrackets />;
    case 'array':
      return <IconListBullets />;
    case 'number':
    case 'integer':
      return <IconHashtag />;
    case 'boolean':
      return <IconToggle />;
    case 'string':
    default:
      return <IconFontStyle />;
  }
};

/**
 * A single level of field selection
 */
type FieldLevelSelectProps = {
  options: FieldOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  label: string;
};

const FieldLevelSelect: React.FC<FieldLevelSelectProps> = ({
  options,
  value,
  onChange,
  placeholder = 'Select field',
  label,
}) => {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger size="sm" aria-label={label} className="w-fit max-w-full min-w-0">
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map(option => (
          <SelectItem key={option.path} value={option.path}>
            <span className="flex items-center gap-2">
              <Icon size="xs" className="text-muted-foreground">
                {getFieldTypeIcon(option.type)}
              </Icon>
              {option.label}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
};

/**
 * Recursive field selector that shows additional dropdowns for nested objects/arrays
 */
export const RuleFieldSelect: React.FC<RuleFieldSelectProps> = ({ schema, value, onChange, className }) => {
  // Parse the current path into segments
  const pathSegments = React.useMemo(() => parseFieldPath(value), [value]);

  // Build the list of selectors needed based on the current value
  const selectors = React.useMemo(() => {
    const result: Array<{
      options: FieldOption[];
      value: string;
      basePath: string;
    }> = [];

    // First level: root schema properties
    const rootOptions = getFieldOptionsFromSchema(schema);
    if (rootOptions.length === 0) return result;

    result.push({
      options: rootOptions,
      value: pathSegments[0] || '',
      basePath: '',
    });

    // For each segment, check if we need to add more selectors
    let currentPath = '';
    for (let i = 0; i < pathSegments.length; i++) {
      const segment = pathSegments[i];
      if (segment === undefined) break;
      currentPath = currentPath ? `${currentPath}.${segment}` : segment;

      const fieldOption = getFieldOptionAtPath(schema, currentPath);
      if (!fieldOption || !fieldOption.hasChildren) break;

      // Get child options for the next level
      const childOptions = getChildFieldOptions(fieldOption, currentPath);
      if (childOptions.length === 0) break;

      // Check if there's a next segment selected
      const nextSegment = pathSegments[i + 1];
      const nextPath = nextSegment ? `${currentPath}.${nextSegment}` : '';

      result.push({
        options: childOptions,
        value: nextPath,
        basePath: currentPath,
      });
    }

    return result;
  }, [schema, pathSegments]);

  // Handle change at a specific level
  const handleChange = React.useCallback(
    (levelIndex: number, newValue: string) => {
      // When changing a level, we truncate any deeper selections
      onChange(newValue);
    },
    [onChange],
  );

  if (selectors.length === 0) {
    return (
      <Txt as="p" variant="body" tone="muted" className={className}>
        No fields available
      </Txt>
    );
  }

  return (
    <div className={cn('flex max-w-full min-w-0 flex-wrap items-center gap-1', className)}>
      {selectors.map((selector, index) => (
        <React.Fragment key={`${selector.basePath}-${index}`}>
          {index > 0 && (
            <Txt as="span" variant="body-sm" tone="muted">
              .
            </Txt>
          )}
          <FieldLevelSelect
            options={selector.options}
            value={selector.value}
            onChange={newValue => handleChange(index, newValue)}
            placeholder={index === 0 ? 'Select field' : 'Select property'}
            label={index === 0 ? 'Field' : 'Property'}
          />
        </React.Fragment>
      ))}
    </div>
  );
};
