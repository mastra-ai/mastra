---
'@mastra/core': minor
---

Added a `placement: 'start'` option to the channel `threadLink` setting. With it, a new channel thread gets its link as a button as soon as the run starts, instead of as a markdown link at the end of the agent's first reply. The typing status is set again after the button posts. If the button can't post, the first reply carries the link as before.

```ts
threadLink: {
  label: 'Open session ↗',
  placement: 'start',
  link: ({ threadId }) => `https://app.example.com/threads/${threadId}`,
},
```
