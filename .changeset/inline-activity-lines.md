---
'@mastra/playground-ui': minor
---

Activity lines now have one look everywhere: inline text beside the reply, whose line lifts on hover. Studio's chat, which drew its tool calls, signals and skills as rows on a hover surface, now matches the managed-agents chat and Factory. Tool approval prompts and the trace views draw inline too.

Signals, skills and notifications draw the same in every chat: a signal names its tag or state as words ("Knowledge scopes"), and skills and notifications read at answer size. A signal opens only when it has more to show than its line: the full detail, then the message, with a copy for it when `copyable` is set. A short message the line holds whole, or an empty one, leaves nothing to open, and a message read in the line keeps its paths as written. `ActivityDetail` takes `verbatim` for that: it shows the text as given instead of relative to the working directory. A long activity label is now cut with an ellipsis, after its detail has given up its room, so the status and duration after it stay in view.

**Removed from `@mastra/playground-ui`**

- The `appearance` prop on `Activity`, `ActivityItem`, `SignalActivity`, `NotificationActivity`, `SkillMessage`, `ActivityFold` and `ToolRunLine`
- `ActivityAppearanceProvider` and the `ActivityAppearance` type
- `activityAppearance` in `AgentChatFeatures`
- `ActivitySpacer`, which only filled the room in a full-width row

Drop the prop or setting; the inline look is what you get:

```tsx
// Before
<AgentChatFeaturesProvider value={{ activityAppearance: 'inline', toolActivity: { summary: 'words' } }}>
  <AgentChat agentId={agentId} threadId={threadId} />
</AgentChatFeaturesProvider>
<Activity appearance="inline" aria-label="Reasoning">…</Activity>

// After
<AgentChatFeaturesProvider value={{ toolActivity: { summary: 'words' } }}>
  <AgentChat agentId={agentId} threadId={threadId} />
</AgentChatFeaturesProvider>
<Activity aria-label="Reasoning">…</Activity>
```
