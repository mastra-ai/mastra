---
'@mastra/factory': minor
---

Removed the `rules` option from Factory's integrations. `GithubIntegration`, `PlatformGithubIntegration`, `GitLabIntegration`, `PlatformGitLabIntegration`, the Linear, Jira and incident.io integrations, and `platform.github` on `MastraFactory` no longer take per-event handler overrides; they always run Factory's built-in handlers. `GithubRuleOverrides` and the other `*RuleOverrides` types and `resolve*Rules` helpers are gone.

Passing `rules` now throws at construction, so a deployment that filtered intake in code doesn't silently start filing every item. Use intake rules instead: to file only issues labelled `factory`, add a rule to the board with the condition `item.labels contains factory`. Items no rule takes get no card.

```ts
// Before
new MastraFactory({ storage, platform: { github: { rules: { issueOpened: onlyLabelled } } } });

// After: drop `rules` and add an intake rule on the board: item.labels contains factory
new MastraFactory({ storage });
```
