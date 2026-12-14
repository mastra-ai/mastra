---
'@mastra/server': minor
'@mastra/client-js': minor
'@mastra/core': patch
'mastra': patch
---

Added experimental `/groups` routes and client methods. Conversations live under their group (`/groups/:groupId/conversations`), including streamed replies with `conversation.stream()`. Each conversation also has a shared task board: `conversation.listTasks()`, `createTask()`, and `updateTask()`. Each post is traced as one span with nested agent runs. Groups accept a `channels` config that connects them to Slack, Discord, and other Chat SDK platforms, mapping each platform thread to a group conversation. On Slack, one bot posts as each agent with its own name and avatar. Groups choose who answers with built-in routers (`routers.mentions()`, `roundRobin()`, `sequence()`, `selector()`) or a custom function, and end agent turns with `stopWhen` conditions such as `maxTurns()` and `textIncludes()`. Stored groups accept a serializable `router` spec. Agents hand off with a `conversation_handoff` tool; `@handles` in agent replies no longer route. Interrupted exchanges are saved and continue with `conversation.resume()`. Agents can pause an exchange with `conversation_ask_human` until a human replies.
