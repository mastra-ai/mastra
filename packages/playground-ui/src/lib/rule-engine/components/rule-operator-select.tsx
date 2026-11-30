import { EqualNot, ListChecks, ListFilter } from 'lucide-react';
import * as React from 'react';

import type { ConditionOperator } from '../types';
import type { RuleOperatorSelectProps } from './types';
import { OPERATOR_LABELS, OPERATORS } from './types';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select/select';
import { Icon } from '@/ds/icons';
import { IconAlignmentLeft } from '@/ds/icons/central/IconAlignmentLeft';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconChevronDoubleLeft } from '@/ds/icons/central/IconChevronDoubleLeft';
import { IconChevronDoubleRight } from '@/ds/icons/central/IconChevronDoubleRight';
import { IconChevronLeftMedium } from '@/ds/icons/central/IconChevronLeftMedium';
import { IconChevronRightMedium } from '@/ds/icons/central/IconChevronRightMedium';
import { IconCircleBanSign } from '@/ds/icons/central/IconCircleBanSign';
import { IconListBullets } from '@/ds/icons/central/IconListBullets';
import { IconMathEquals } from '@/ds/icons/central/IconMathEquals';
import { IconPageCross } from '@/ds/icons/central/IconPageCross';
import { IconPageTextSearch } from '@/ds/icons/central/IconPageTextSearch';
import { cn } from '@/lib/utils';

/**
 * Icons for each operator type
 */
const OPERATOR_ICONS: Record<ConditionOperator, React.ReactNode> = {
  equals: <IconMathEquals />,
  not_equals: <EqualNot />,
  contains: <IconPageTextSearch />,
  not_contains: <IconAlignmentLeft />,
  greater_than: <IconChevronRightMedium />,
  less_than: <IconChevronLeftMedium />,
  greater_than_or_equal: <IconChevronDoubleRight />,
  less_than_or_equal: <IconChevronDoubleLeft />,
  in: <IconListBullets />,
  not_in: <IconPageCross />,
  exists: <IconCheckmark2Medium />,
  not_exists: <IconCircleBanSign />,
  some: <ListFilter />,
  every: <ListChecks />,
};

/**
 * Select component for choosing a rule operator
 */
export const RuleOperatorSelect: React.FC<RuleOperatorSelectProps> = ({ value, onChange, operators, className }) => {
  const operatorList = operators ?? OPERATORS;

  // The select reports no value while its items change under it (a field switch swaps the operator list).
  return (
    <Select value={value} onValueChange={next => next && next !== value && onChange(next)}>
      <SelectTrigger size="sm" aria-label="Operator" className={cn('w-fit max-w-full min-w-0', className)}>
        <SelectValue placeholder="Select operator" />
      </SelectTrigger>
      <SelectContent>
        {operatorList.map(operator => (
          <SelectItem key={operator} value={operator}>
            <span className="flex items-center gap-2">
              <Icon size="xs" className="text-muted-foreground">
                {OPERATOR_ICONS[operator]}
              </Icon>
              {OPERATOR_LABELS[operator]}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
};
