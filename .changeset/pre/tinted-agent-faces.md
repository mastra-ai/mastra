---
'@mastra/playground-ui': minor
---

`Avatar` with a `name` takes a `hue` from the categorical palette in place of `color` and `textColor`. The initial's circle gets a tint of that hue and drops its border; avatars up to `control` size get a stronger fill, `md` and up a soft one. `AgentAvatarUpload` takes `hue` the same way.

**Breaking:** `color` and `textColor` are removed from `Avatar` and `AgentAvatarUpload`. Pass a `hue` instead.

```tsx
import { hueForName } from '@mastra/playground-ui/utils/colors';

// Before
<Avatar name={agent.name} color="var(--badge-purple-strong)" textColor="var(--badge-purple-foreground)" />

// After
<Avatar name={agent.name} hue={hueForName(agent.id)} />
```

Agent chat takes a `welcomeAvatar` slot that replaces the avatar in an empty thread's greeting, so a host can show the agent's own tinted face there.

```tsx
<AgentChatFeaturesProvider value={{ slots: { welcomeAvatar: <Avatar name={agent.name} hue={hue} size="lg" /> } }}>
  <AgentChat agentId={agent.id} threadId={threadId} />
</AgentChatFeaturesProvider>
```
