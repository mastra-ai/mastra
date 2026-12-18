---
'@mastra/core': minor
'@mastra/server': patch
'@mastra/client-js': patch
---

Improved experimental groups for agents that do real work in task threads. Agent turns now run the agent's own steps (`defaultOptions.maxSteps`), so tool results reach the agent before it posts. A task's thread stays open after the assignee's first reply so people can keep talking to the assignee there, and completing the task closes it. Tasks take an optional `brief` that opens the task's thread while `content` stays the short title, or that only the assignee sees with `briefing: 'private'`. Custom routers receive the `conversation` a post is in, so a thread can route differently from the main conversation. A participant set to `reply: 'tool'` posts only through the `group_reply` tool. Subscribers to a conversation receive `thread.message.created` events for new messages in its threads. Threads opened without a title now save on Postgres and LibSQL.

Added the `backgroundTasks` group option. With it, each assigned task runs in its own thread in the background, so the conversation keeps taking posts while assignees work and tasks for the same assignee run side by side. When a task completes, its creator is told and reports in the conversation, and the task's thread stays open for follow-ups. Added the `group_task_post` tool, which lets an agent post in another task's thread, for example to pass review feedback to that task's assignee.

```typescript
const group = new Group({
  participants: { lead: leadAgent, worker: { agent: workerAgent, reply: 'tool' } },
  router: ({ message, conversation }) =>
    message.role === 'human' ? (conversation.parent ? 'worker' : 'lead') : [],
});

await conversation.createTask({
  content: 'Draft the report',
  brief: 'Two pages on Q3 churn, as a PDF.',
  assignee: 'worker',
});
```
