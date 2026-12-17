---
'@mastra/connect': patch
---

`slackChannelTools()` no longer includes `slack_invite_shared`, because the default Slack app manifest no longer requests the `conversations.connect:write` scope it needs. Configs that still name `slack_invite_shared` in `allowTools` or `disallowTools` keep working; the name is ignored.

To invite people through Slack Connect, use `tools()` with a platform `slack` connection instead:

```ts
// Before
tools: { ...slackChannelTools({ allowTools: ['slack_invite_shared'] }) }

// After
tools: tools({ providers: ['slack'], allowTools: ['slack_invite_shared'] })
```
