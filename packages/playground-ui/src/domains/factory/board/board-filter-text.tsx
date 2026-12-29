import { Fragment } from 'react';

import { boardFilterOptions } from './board-filter-fields';
import type { BoardFilterField } from './board-filter-fields';
import { iconSizeClasses } from '@/ds/icons/icon-size-classes';
import { cn } from '@/lib/utils';

const SHOWN_VALUES = 2;

function pickedOptions(field: BoardFilterField, values: ReadonlySet<string>) {
  const options = new Map(boardFilterOptions(field, [...values]).map(option => [option.value, option]));
  return [...values].flatMap(value => options.get(value) ?? []);
}

/** The word between two picked values, which says whether a card needs one of them or both. */
function joiner(field: BoardFilterField): string {
  return field.matchesAll ? 'and' : 'or';
}

/** A filter in words: "bug and voice", "opened by octocat or hubot", "any" without a value. */
export function boardFilterText(field: BoardFilterField, values: ReadonlySet<string>): string {
  const labels = pickedOptions(field, values).map(option => option.label ?? option.value);
  if (labels.length === 0) return 'any';
  return [field.relation, labels.join(` ${joiner(field)} `)].filter(Boolean).join(' ');
}

/**
 * The same filter for a chip, cut to two values and a count: the first value's icon apart, for the chip to lead with,
 * unless the filter starts with words.
 */
export function boardFilterChipContent(field: BoardFilterField, values: ReadonlySet<string>) {
  const options = pickedOptions(field, values);
  if (options.length === 0) {
    return {
      icon: field.icon && <field.icon aria-hidden />,
      content: (
        <>
          <span className="shrink-0">{field.label}</span>
          <span className="shrink-0 text-muted-foreground">any</span>
        </>
      ),
    };
  }
  const more = options.length - SHOWN_VALUES;
  const icon = field.relation ? undefined : options[0]?.start;
  return {
    icon,
    content: (
      <>
        {field.relation && <span className="shrink-0 text-muted-foreground">{field.relation}</span>}
        {options.slice(0, SHOWN_VALUES).map((option, index) => (
          <Fragment key={option.value}>
            {index > 0 && <span className="shrink-0 text-muted-foreground">{joiner(field)}</span>}
            <span className={cn('flex min-w-0 items-center gap-(--control-gap)', iconSizeClasses.sm)}>
              {(index > 0 || !icon) && option.start}
              <span className="max-w-32 truncate">{option.label ?? option.value}</span>
            </span>
          </Fragment>
        ))}
        {more > 0 && <span className="shrink-0 text-muted-foreground tabular-nums">+{more}</span>}
      </>
    ),
  };
}
