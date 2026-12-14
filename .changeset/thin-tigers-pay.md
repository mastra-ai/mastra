---
'@mastra/core': minor
'@mastra/client-js': patch
'@mastra/server': patch
'mastra': patch
---

Added experimental groups and conversations. A group is a set of agents that work together, and a conversation is a shared transcript where people and agents talk. Agents respond to @mentions or observe the conversation and open side threads on their own. Conversations are stored in existing memory threads, so no migrations are needed.

```typescript
const group = await mastra.groups.create({
  resourceId: 'user-123',
  name: 'Launch team',
  participants: { writer: { id: 'writer' }, reviewer: { id: 'reviewer', participation: 'observe' } },
});
const conversation = await group.createConversation({ title: 'Relay launch' });
await conversation.send({ sender: 'abhi', content: '@writer draft a tagline' });
```
