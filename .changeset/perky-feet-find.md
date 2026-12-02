---
'@mastra/evals': patch
---

Fixed negated eval matchers passing when the test setup is wrong. `expect(result).not.toHaveScoreAbove(...)` and the other matchers now fail when the result wasn't awaited, the scorer name has a typo, or no gates or thresholds were configured. Scorer ids that contain a dot, such as `judge-gpt-4.1`, are now found.
