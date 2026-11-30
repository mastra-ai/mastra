import { describe, expect, it } from 'vitest';

import type { Rule, RuleGroup } from '../types';
import { dropResult } from './use-rule-move';

const plan: Rule = { field: 'plan', operator: 'equals', value: 'pro' };
const seats: Rule = { field: 'seats', operator: 'greater_than', value: 5 };
const region: Rule = { field: 'region', operator: 'equals', value: 'eu' };

describe('dropResult', () => {
  it('keeps a change made during the drag instead of reverting it', () => {
    const dragged = JSON.stringify(plan);
    // While `plan` is being dragged, the owner changes another rule (an undo, say).
    const latest: RuleGroup = { operator: 'AND', conditions: [plan, { ...seats, value: 50 }, region] };

    expect(dropResult(latest, [0], dragged, { group: [], index: 3 }, 3)?.root).toEqual({
      operator: 'AND',
      conditions: [{ ...seats, value: 50 }, region, plan],
    });
  });

  it('does nothing when the dragged row itself changed or moved during the drag', () => {
    const dragged = JSON.stringify(plan);
    const swapped: RuleGroup = { operator: 'AND', conditions: [seats, plan, region] };

    expect(dropResult(swapped, [0], dragged, { group: [], index: 3 }, 3)).toBeUndefined();
  });
});
