import type { RuleGroup } from '../types';

import { Select, SelectContent, SelectItem, SelectTrigger } from '@/ds/components/Select/select';
import { Txt } from '@/ds/components/Txt';

const connectorClassName = 'flex h-control-sm shrink-0 items-center sm:w-16 sm:justify-center';

/** The word in front of a condition: "Where" on the first, then the group's "and" or "or", which switches all of them. */
export function RuleConnector({
  index,
  operator,
  onChange,
}: {
  index: number;
  operator: RuleGroup['operator'];
  onChange: (operator: RuleGroup['operator']) => void;
}) {
  if (index === 0) {
    return (
      <span className={connectorClassName}>
        <Txt as="span" variant="caption" tone="muted">
          Where
        </Txt>
      </span>
    );
  }
  return (
    <span className={connectorClassName}>
      <Select value={operator} onValueChange={next => next && next !== operator && onChange(next)}>
        <SelectTrigger
          size="sm"
          variant="ghost"
          aria-label="Match all or any"
          // Below `sm` the connector sits flush left, so the ghost trigger's own inset would push "and" past "Where".
          className="w-fit max-sm:-ml-(--control-px)"
        >
          <Txt as="span" variant="caption" tone="muted">
            {operator === 'AND' ? 'and' : 'or'}
          </Txt>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="AND">
            <span className="flex items-baseline gap-2">
              and
              <Txt as="span" variant="caption" tone="muted">
                all must match
              </Txt>
            </span>
          </SelectItem>
          <SelectItem value="OR">
            <span className="flex items-baseline gap-2">
              or
              <Txt as="span" variant="caption" tone="muted">
                any can match
              </Txt>
            </span>
          </SelectItem>
        </SelectContent>
      </Select>
    </span>
  );
}
