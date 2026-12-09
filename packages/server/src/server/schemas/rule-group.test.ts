import { describe, expect, it } from 'vitest';
import { ruleGroupSchema } from './rule-group';

const group = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

describe('ruleGroupSchema', () => {
  it('accepts some and every with the conditions each element is tested against', () => {
    const rules = group(
      {
        field: 'labels',
        operator: 'some',
        value: { operator: 'AND', conditions: [{ field: 'name', operator: 'equals', value: 'bug' }] },
      },
      {
        field: 'sizes',
        operator: 'every',
        value: { operator: 'OR', conditions: [{ field: '', operator: 'greater_than', value: 0 }] },
      },
    );
    expect(ruleGroupSchema.parse(rules)).toEqual(rules);
  });

  it('accepts some inside nested groups', () => {
    const some = { field: 'reviews', operator: 'some', value: group({ field: 'state', operator: 'exists' }) };
    expect(ruleGroupSchema.safeParse(group(group(group(some)))).success).toBe(true);
  });

  it('refuses some or every without element conditions', () => {
    expect(ruleGroupSchema.safeParse(group({ field: 'labels', operator: 'some' })).success).toBe(false);
    expect(ruleGroupSchema.safeParse(group({ field: 'labels', operator: 'every', value: 'bug' })).success).toBe(false);
  });

  it('refuses some or every inside element conditions', () => {
    const nested = {
      field: 'reviews',
      operator: 'some',
      value: group({ field: 'comments', operator: 'every', value: group({ field: 'body', operator: 'exists' }) }),
    };
    expect(ruleGroupSchema.safeParse(group(nested)).success).toBe(false);
  });

  it('accepts an OR element group', () => {
    const rules = group({
      field: 'labels',
      operator: 'some',
      value: {
        operator: 'OR',
        conditions: [
          { field: 'name', operator: 'equals', value: 'docs' },
          { field: 'name', operator: 'equals', value: 'wontfix' },
        ],
      },
    });
    expect(ruleGroupSchema.parse(rules)).toEqual(rules);
  });

  it.each([
    ['an empty conditions key', []],
    [
      'a some hidden in the conditions key',
      [{ field: 'x', operator: 'some', value: group({ field: '', operator: 'exists' }) }],
    ],
    ['conditions: null', null],
  ])('refuses group keys on an element condition: %s', (_, conditions) => {
    const smuggled = {
      field: 'labels',
      operator: 'some',
      value: group({ field: 'name', operator: 'equals', value: 'bug', conditions }),
    };
    expect(ruleGroupSchema.safeParse(group(smuggled)).success).toBe(false);
  });
});
