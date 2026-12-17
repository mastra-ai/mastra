---
'@mastra/playground-ui': minor
---

Activity lines now have one look everywhere: inline text beside the reply, whose line lifts on hover. Studio's chat, which drew its tool calls, signals and skills as rows on a hover surface, now matches the managed-agents chat and Factory. Tool approval prompts and the trace views draw inline too.

Signals, skills and notifications draw the same in every chat: a signal names its tag or state as words ("Knowledge scopes"), and skills and notifications read at answer size. `copyable` on `SignalActivity` still opens onto the message with a copy for it.

**Removed from `@mastra/playground-ui`**

- The `appearance` prop on `Activity`, `ActivityItem`, `SignalActivity`, `NotificationActivity`, `SkillMessage`, `ActivityFold` and `ToolRunLine`
- `ActivityAppearanceProvider` and the `ActivityAppearance` type
- `activityAppearance` in `AgentChatFeatures`
- `ActivitySpacer`, which only filled the room in a full-width row

Drop the prop or setting; the inline look is what you get:

```tsx
// Before
<AgentChat features={{ activityAppearance: 'inline', toolActivity: { summary: 'words' } }} />
<Activity appearance="inline" aria-label="Reasoning">…</Activity>

// After
<AgentChat features={{ toolActivity: { summary: 'words' } }} />
<Activity aria-label="Reasoning">…</Activity>
```
