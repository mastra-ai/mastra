import { z } from 'zod/v4';

/**
 * Rule and RuleGroup schemas for conditional prompt block evaluation.
 *
 * Uses a fixed nesting depth (3 levels) to avoid infinite recursion
 * when converting to JSON Schema / OpenAPI.
 */
const VALUE_OPERATORS = [
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'greater_than',
  'less_than',
  'greater_than_or_equal',
  'less_than_or_equal',
  'in',
  'not_in',
  'exists',
  'not_exists',
] as const;
const ARRAY_OPERATORS = ['some', 'every'] as const;

/** Conditions tested against each array element; fields are paths inside the element, `''` the element itself. */
const elementRuleGroupSchema = z.object({
  operator: z.enum(['AND', 'OR']),
  conditions: z.array(
    // Strict: the refinement below only checks the value, so an extra `conditions` key would reach the evaluator,
    // which reads it as a nested group.
    z
      .object({
        field: z.string(),
        operator: z.enum(VALUE_OPERATORS),
        value: z.unknown().optional(),
      })
      .strict(),
  ),
});

export const ruleSchema = z
  .object({
    field: z.string(),
    operator: z.enum([...VALUE_OPERATORS, ...ARRAY_OPERATORS]),
    value: z
      .unknown()
      .optional()
      .describe(
        'The value to compare against. For `some` and `every`, the conditions each element of the array field is tested against: `{ operator: "AND" | "OR", conditions: [...] }`, with fields inside the element.',
      ),
  })
  .superRefine((rule, ctx) => {
    if (!(ARRAY_OPERATORS as readonly string[]).includes(rule.operator)) return;
    const element = elementRuleGroupSchema.safeParse(rule.value);
    for (const issue of element.error?.issues ?? []) {
      ctx.addIssue({ code: 'custom', path: ['value', ...issue.path], message: issue.message });
    }
  });

const ruleGroupDepth2 = z.object({
  operator: z.enum(['AND', 'OR']),
  conditions: z.array(ruleSchema),
});

const ruleGroupDepth1 = z.object({
  operator: z.enum(['AND', 'OR']),
  conditions: z.array(z.union([ruleSchema, ruleGroupDepth2])),
});

export const ruleGroupSchema = z.object({
  operator: z.enum(['AND', 'OR']),
  conditions: z.array(z.union([ruleSchema, ruleGroupDepth1])),
});
