import { z } from 'zod';

/** How risky merging a change is, from the safest to the riskiest, judged on the change rather than on the findings. */
export const MERGE_RISK_LEVELS = ['minimal', 'low', 'moderate', 'high', 'critical'] as const;

/** The only place that defines the scale for the reviewer: the skills point here instead of repeating it. */
export const mergeRiskSchema = z.object({
  level: z
    .enum(MERGE_RISK_LEVELS)
    .describe(
      'minimal: docs or tests only. low: local, well tested, easy to revert. moderate: shared code, a public API, or several packages. high: a migration, auth, billing, concurrency, or hard to revert. critical: an irreversible data change, or large impact with weak verification.',
    ),
  reason: z.string().trim().min(1).describe('One short sentence: what about the change sets this level.'),
});

export type MergeRisk = z.infer<typeof mergeRiskSchema>;
