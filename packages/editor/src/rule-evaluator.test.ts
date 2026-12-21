import type { Rule, RuleGroup } from '@mastra/core/storage';
import { describe, it, expect } from 'vitest';
import { evaluateRuleGroup } from './rule-evaluator';

describe('evaluateRuleGroup', () => {
  describe('empty conditions', () => {
    it('should return true for empty AND group', () => {
      expect(evaluateRuleGroup({ operator: 'AND', conditions: [] }, {})).toBe(true);
    });

    it('should return true for empty OR group', () => {
      expect(evaluateRuleGroup({ operator: 'OR', conditions: [] }, {})).toBe(true);
    });
  });

  describe('equals / not_equals', () => {
    it.each([
      ['should pass for equals match', 'equals', 'admin', true],
      ['should fail for equals mismatch', 'equals', 'user', false],
      ['should pass for not_equals mismatch', 'not_equals', 'user', true],
      ['should fail for not_equals match', 'not_equals', 'admin', false],
    ] as const)('%s', (_title, operator, role, expected) => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'role', operator, value: 'admin' }],
      };
      expect(evaluateRuleGroup(group, { role })).toBe(expected);
    });
  });

  describe('contains / not_contains', () => {
    it.each([
      ['should pass for string contains', 'contains', 'lic', true],
      ['should fail for string not containing', 'contains', 'xyz', false],
      ['should pass for not_contains when absent from string', 'not_contains', 'xyz', true],
      ['should fail for not_contains when present', 'not_contains', 'lic', false],
    ] as const)('%s', (_title, operator, value, expected) => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'name', operator, value }],
      };
      expect(evaluateRuleGroup(group, { name: 'Alice' })).toBe(expected);
    });

    it('should pass for array contains', () => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'tags', operator: 'contains', value: 'vip' }],
      };
      expect(evaluateRuleGroup(group, { tags: ['vip', 'active'] })).toBe(true);
    });

    it.each([
      ['should return false for contains on non-string/non-array', 'contains', false],
      ['should return true for not_contains on non-string/non-array', 'not_contains', true],
    ] as const)('%s', (_title, operator, expected) => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'count', operator, value: 1 }],
      };
      expect(evaluateRuleGroup(group, { count: 42 })).toBe(expected);
    });
  });

  describe('comparison operators', () => {
    it('should pass greater_than', () => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'age', operator: 'greater_than', value: 18 }],
      };
      expect(evaluateRuleGroup(group, { age: 25 })).toBe(true);
    });

    it('should fail greater_than when equal', () => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'age', operator: 'greater_than', value: 25 }],
      };
      expect(evaluateRuleGroup(group, { age: 25 })).toBe(false);
    });

    it('should pass less_than', () => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'age', operator: 'less_than', value: 30 }],
      };
      expect(evaluateRuleGroup(group, { age: 25 })).toBe(true);
    });

    it('should pass greater_than_or_equal when equal', () => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'age', operator: 'greater_than_or_equal', value: 25 }],
      };
      expect(evaluateRuleGroup(group, { age: 25 })).toBe(true);
    });

    it('should pass less_than_or_equal when equal', () => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'age', operator: 'less_than_or_equal', value: 25 }],
      };
      expect(evaluateRuleGroup(group, { age: 25 })).toBe(true);
    });

    it('should fail comparison on non-numeric', () => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'age', operator: 'greater_than', value: 18 }],
      };
      expect(evaluateRuleGroup(group, { age: 'twenty' })).toBe(false);
    });
  });

  describe('in / not_in', () => {
    it.each([
      ['should pass when value is in array', 'in', 'admin', true],
      ['should fail when value is not in array', 'in', 'viewer', false],
      ['should pass not_in when value absent', 'not_in', 'viewer', true],
      ['should fail not_in when value present', 'not_in', 'admin', false],
    ] as const)('%s', (_title, operator, role, expected) => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'role', operator, value: ['admin', 'editor'] }],
      };
      expect(evaluateRuleGroup(group, { role })).toBe(expected);
    });
  });

  describe('exists / not_exists', () => {
    it.each([
      ['should pass exists when field has a value', 'Alice', true],
      ['should fail exists when field is null', null, false],
    ] as const)('%s', (_title, name, expected) => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'name', operator: 'exists', value: null }],
      };
      expect(evaluateRuleGroup(group, { name })).toBe(expected);
    });

    it.each([
      ['should fail exists when field is undefined', 'exists', false],
      ['should pass not_exists when field is undefined', 'not_exists', true],
    ] as const)('%s', (_title, operator, expected) => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'name', operator, value: null }],
      };
      expect(evaluateRuleGroup(group, {})).toBe(expected);
    });
  });

  describe('nested path resolution', () => {
    it('should evaluate rules using dot-notation paths', () => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'user.role', operator: 'equals', value: 'admin' }],
      };
      expect(evaluateRuleGroup(group, { user: { role: 'admin' } })).toBe(true);
    });

    it('should handle missing intermediate path segments', () => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'user.profile.role', operator: 'exists', value: null }],
      };
      expect(evaluateRuleGroup(group, { user: {} })).toBe(false);
    });
  });

  describe('AND grouping', () => {
    it.each([
      ['should pass when all conditions pass', true],
      ['should fail when one condition fails', false],
    ] as const)('%s', (_title, active) => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [
          { field: 'role', operator: 'equals', value: 'admin' },
          { field: 'active', operator: 'equals', value: true },
        ],
      };
      expect(evaluateRuleGroup(group, { role: 'admin', active })).toBe(active);
    });
  });

  describe('OR grouping', () => {
    it.each([
      ['should pass when at least one condition passes', 'editor', true],
      ['should fail when no conditions pass', 'viewer', false],
    ] as const)('%s', (_title, role, expected) => {
      const group: RuleGroup = {
        operator: 'OR',
        conditions: [
          { field: 'role', operator: 'equals', value: 'admin' },
          { field: 'role', operator: 'equals', value: 'editor' },
        ],
      };
      expect(evaluateRuleGroup(group, { role })).toBe(expected);
    });
  });

  describe('nested RuleGroups', () => {
    it('should evaluate nested groups recursively', () => {
      // (role == admin) AND (tier == gold OR tier == platinum)
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [
          { field: 'role', operator: 'equals', value: 'admin' },
          {
            operator: 'OR',
            conditions: [
              { field: 'tier', operator: 'equals', value: 'gold' },
              { field: 'tier', operator: 'equals', value: 'platinum' },
            ],
          },
        ],
      };
      expect(evaluateRuleGroup(group, { role: 'admin', tier: 'platinum' })).toBe(true);
      expect(evaluateRuleGroup(group, { role: 'admin', tier: 'silver' })).toBe(false);
      expect(evaluateRuleGroup(group, { role: 'user', tier: 'gold' })).toBe(false);
    });

    it('should handle deeply nested groups', () => {
      const group: RuleGroup = {
        operator: 'OR',
        conditions: [
          {
            operator: 'AND',
            conditions: [
              { field: 'a', operator: 'equals', value: 1 },
              { field: 'b', operator: 'equals', value: 2 },
            ],
          },
          {
            operator: 'AND',
            conditions: [
              { field: 'c', operator: 'equals', value: 3 },
              { field: 'd', operator: 'equals', value: 4 },
            ],
          },
        ],
      };
      expect(evaluateRuleGroup(group, { a: 1, b: 2, c: 0, d: 0 })).toBe(true);
      expect(evaluateRuleGroup(group, { a: 0, b: 0, c: 3, d: 4 })).toBe(true);
      expect(evaluateRuleGroup(group, { a: 1, b: 0, c: 3, d: 0 })).toBe(false);
    });
  });

  describe('some / every', () => {
    const pullRequest = {
      labels: [{ name: 'bug' }, { name: 'docs' }],
      reviews: [
        { state: 'commented', user: { login: 'alice' } },
        { state: 'approved', user: { login: 'bob' } },
      ],
      sizes: [3, 5],
    };
    const on = (field: string, operator: 'some' | 'every', ...conditions: Rule[]): RuleGroup => ({
      operator: 'AND',
      conditions: [{ field, operator, value: { operator: 'AND', conditions } }],
    });

    it('passes some when one element matches', () => {
      expect(
        evaluateRuleGroup(on('labels', 'some', { field: 'name', operator: 'equals', value: 'bug' }), pullRequest),
      ).toBe(true);
      expect(
        evaluateRuleGroup(on('labels', 'some', { field: 'name', operator: 'equals', value: 'wontfix' }), pullRequest),
      ).toBe(false);
    });

    it('tests every element condition against the same element', () => {
      const approvedBy = (login: string) =>
        on(
          'reviews',
          'some',
          { field: 'state', operator: 'equals', value: 'approved' },
          { field: 'user.login', operator: 'equals', value: login },
        );
      expect(evaluateRuleGroup(approvedBy('bob'), pullRequest)).toBe(true);
      // alice reviewed and someone approved, but alice didn't approve.
      expect(evaluateRuleGroup(approvedBy('alice'), pullRequest)).toBe(false);
    });

    it('passes every only when all elements match', () => {
      expect(evaluateRuleGroup(on('labels', 'every', { field: 'name', operator: 'exists' }), pullRequest)).toBe(true);
      expect(
        evaluateRuleGroup(on('labels', 'every', { field: 'name', operator: 'equals', value: 'bug' }), pullRequest),
      ).toBe(false);
    });

    it('negates every with a negative element condition, so no element matches', () => {
      const noWontfix = on('labels', 'every', { field: 'name', operator: 'not_equals', value: 'wontfix' });
      expect(evaluateRuleGroup(noWontfix, pullRequest)).toBe(true);
      expect(evaluateRuleGroup(noWontfix, { labels: [{ name: 'wontfix' }] })).toBe(false);
    });

    it('tests plain values with an empty field', () => {
      expect(
        evaluateRuleGroup(on('sizes', 'every', { field: '', operator: 'greater_than', value: 2 }), pullRequest),
      ).toBe(true);
      expect(
        evaluateRuleGroup(on('sizes', 'some', { field: '', operator: 'greater_than', value: 5 }), pullRequest),
      ).toBe(false);
    });

    it('fails some and passes every on an empty array', () => {
      const name = { field: 'name', operator: 'equals', value: 'bug' } as const;
      expect(evaluateRuleGroup(on('labels', 'some', name), { labels: [] })).toBe(false);
      expect(evaluateRuleGroup(on('labels', 'every', name), { labels: [] })).toBe(true);
    });

    it('fails both on a field that is missing or not an array', () => {
      const name = { field: 'name', operator: 'exists' } as const;
      for (const context of [{}, { labels: null }, { labels: 'bug' }, { labels: { name: 'bug' } }]) {
        expect(evaluateRuleGroup(on('labels', 'some', name), context)).toBe(false);
        expect(evaluateRuleGroup(on('labels', 'every', name), context)).toBe(false);
      }
    });

    it('passes an OR element group when any of its conditions matches the element', () => {
      const docsOrWontfix = (operator: 'some' | 'every'): RuleGroup => ({
        operator: 'AND',
        conditions: [
          {
            field: 'labels',
            operator,
            value: {
              operator: 'OR',
              conditions: [
                { field: 'name', operator: 'equals', value: 'docs' },
                { field: 'name', operator: 'equals', value: 'wontfix' },
              ],
            },
          },
        ],
      });
      expect(evaluateRuleGroup(docsOrWontfix('some'), pullRequest)).toBe(true);
      expect(evaluateRuleGroup(docsOrWontfix('every'), pullRequest)).toBe(false);
      expect(evaluateRuleGroup(docsOrWontfix('every'), { labels: [{ name: 'docs' }, { name: 'wontfix' }] })).toBe(true);
    });

    // Stored rules don't always pass the server schema: element conditions are leaves, and anything else fails.
    describe('malformed element conditions fail without throwing', () => {
      const withElement = (...conditions: unknown[]): RuleGroup => ({
        operator: 'AND',
        conditions: [{ field: 'labels', operator: 'some', value: { operator: 'AND', conditions } }],
      });
      const featureOnly = { labels: [{ name: 'feature' }] };

      it('a leaf with a stray empty conditions key', () => {
        const stray = withElement({ field: 'name', operator: 'equals', value: 'bug', conditions: [] });
        expect(evaluateRuleGroup(stray, featureOnly)).toBe(false);
      });

      it('a some nested inside an element condition', () => {
        const nested = withElement({
          field: 'aliases',
          operator: 'some',
          value: { operator: 'AND', conditions: [{ field: '', operator: 'exists' }] },
        });
        expect(evaluateRuleGroup(nested, { labels: [{ aliases: ['x'] }] })).toBe(false);
      });

      it('a group nested inside an element condition, conditions null, or a non-object', () => {
        expect(() =>
          evaluateRuleGroup(withElement({ field: 'name', operator: 'exists', conditions: null }), featureOnly),
        ).not.toThrow();
        expect(
          evaluateRuleGroup(withElement({ field: 'name', operator: 'exists', conditions: null }), featureOnly),
        ).toBe(false);
        expect(evaluateRuleGroup(withElement({ operator: 'AND', conditions: [] }), featureOnly)).toBe(false);
        expect(evaluateRuleGroup(withElement(null), featureOnly)).toBe(false);
      });

      it('an element group without an AND or OR operator', () => {
        const group: RuleGroup = {
          operator: 'AND',
          conditions: [
            {
              field: 'labels',
              operator: 'some',
              value: { operator: 'XOR', conditions: [{ field: 'name', operator: 'exists' }] },
            },
          ],
        };
        expect(evaluateRuleGroup(group, featureOnly)).toBe(false);
      });
    });

    it('counts an empty array as present for exists and not_exists', () => {
      const exists = (operator: 'exists' | 'not_exists'): RuleGroup => ({
        operator: 'AND',
        conditions: [{ field: 'labels', operator }],
      });
      expect(evaluateRuleGroup(exists('exists'), { labels: [] })).toBe(true);
      expect(evaluateRuleGroup(exists('not_exists'), { labels: [] })).toBe(false);
      expect(evaluateRuleGroup(exists('exists'), {})).toBe(false);
      expect(evaluateRuleGroup(exists('not_exists'), {})).toBe(true);
    });

    it('fails without element conditions', () => {
      const group: RuleGroup = { operator: 'AND', conditions: [{ field: 'labels', operator: 'some', value: 'bug' }] };
      expect(evaluateRuleGroup(group, pullRequest)).toBe(false);
    });

    it('works inside nested groups', () => {
      const group: RuleGroup = {
        operator: 'OR',
        conditions: [
          { field: 'draft', operator: 'equals', value: true },
          {
            operator: 'AND',
            conditions: [
              {
                field: 'labels',
                operator: 'some',
                value: { operator: 'AND', conditions: [{ field: 'name', operator: 'equals', value: 'docs' }] },
              },
            ],
          },
        ],
      };
      expect(evaluateRuleGroup(group, pullRequest)).toBe(true);
    });
  });

  describe('unknown operator', () => {
    it('should return false for an unknown operator', () => {
      const group: RuleGroup = {
        operator: 'AND',
        conditions: [{ field: 'x', operator: 'banana' as any, value: 1 }],
      };
      expect(evaluateRuleGroup(group, { x: 1 })).toBe(false);
    });
  });
});
