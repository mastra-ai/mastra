---
'@mastra/factory': patch
---

Undocumented imports of the files behind the Slack integration no longer resolve, and have no supported replacement:

- `@mastra/factory/integrations/slack/*`, except `integrations/slack/integration`
- `@mastra/factory/integrations/channel-thread-announcements`

The documented import still works, and Slack behaves the same:

```ts
import { SlackIntegration } from '@mastra/factory/integrations/slack/integration';
```
