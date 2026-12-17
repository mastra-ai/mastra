---
'@mastra/playground-ui': patch
---

Factory session pages now name the agents at work. The card's stage pill shows the project agent that runs the card's phase next to the phase's name, each phase in its menu names its agent, and the header's top left names the session's agent when the host passes `agentName` to `SessionHost`. With `agentName` set and no `composerPlaceholder`, the empty composer reads "Ask Gavin". Phases run by Factory's default code agent, servers older than phase agents, and hosts that pass no `agentName` look the same as before.

```tsx
<SessionHostContext.Provider value={{ ...host, agentName: 'Gavin' }}>
```
