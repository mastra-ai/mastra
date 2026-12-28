---
'@mastra/factory': minor
---

Added an experimental `experimentalPromptSuggestions` option to `MastraFactory`, off by default. When set, the web composer offers the message you're likely to send next after each reply.

```ts
new MastraFactory({ storage, experimentalPromptSuggestions: true });
```

Each suggestion is one low-cost model call, made after the reply has ended. Only turns a person starts in the web app make one: board automation, webhooks and Slack never do.
