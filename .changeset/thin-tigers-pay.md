---
'@mastra/core': minor
'@mastra/server': minor
'@mastra/client-js': minor
'mastra': patch
---

Added experimental groups. A group is a set of agents that work together in conversations: shared transcripts where people and agents talk. Conversations are stored in existing memory threads, so no migrations are needed.

```typescript
const group = await mastra.groups.create({
  resourceId: 'user-123',
  name: 'Launch team',
  participants: {
    writer: { id: 'writer' },
    reviewer: { id: 'reviewer', participation: 'observe' },
  },
})
const conversation = await group.createConversation({ title: 'Relay launch' })
await conversation.send({ sender: 'abhi', content: '@writer draft a tagline' })
```

- **Routing**: built-in routers from `@mastra/core/group` (`routers.mentions()`, `roundRobin()`, `sequence()`, `selector()`) or a custom function decide who answers. `stopWhen` conditions such as `maxTurns()` and `textIncludes()` end agent turns. Agents hand off with the `conversation_handoff` tool.
- **Observers**: agents with `participation: 'observe'` see every post. Give one a `gate` to let a cheaper decision model choose when it replies, before the agent runs.
- **Threads and tasks**: agents open side threads and share a team board (`team_task_create`, `team_task_update`, `team_task_check`). Assigned tasks run in their own thread.
- **Humans in the loop**: `conversation_ask_human` pauses an exchange until a person replies. Interrupted exchanges are saved and continue with `conversation.resume()`.
- **Channels and tracing**: a `channels` config connects a group to Slack, Discord, and other Chat SDK platforms. Each post is traced as one span with nested agent runs.
- **Server and client**: `/groups` routes and `client.getGroup(id)` handles with `createConversation()`, `post()`, `send()`, `stream()`, `subscribe()`, `branch()`, task methods, and `resume()`.
