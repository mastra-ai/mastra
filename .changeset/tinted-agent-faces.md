---
'@mastra/playground-ui': minor
---

`Avatar` with a `name` takes a `hue` from the categorical palette in place of `color` and `textColor`. The initial's circle gets a tint of that hue and drops its border; avatars up to `control` size get a stronger fill, `md` and up a soft one. `AgentAvatarUpload` takes `hue` the same way.

```tsx
import { hueForName } from '@mastra/playground-ui/utils/colors';

<Avatar name={agent.name} hue={hueForName(agent.id)} size="sm" />
```

Agent chat takes a `welcomeAvatar` slot that replaces the avatar in an empty thread's greeting, so a host can show the agent's own tinted face there.
