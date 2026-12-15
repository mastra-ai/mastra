---
'@mastra/connect': minor
---

Added `slackChannelTools()`, which gives an agent connected through the `slack-channels` channel the generated Slack tools without a separate platform `slack` tools connection. The tools call the Slack Web API directly as the agent's own minted Slack app, resolving the installation's bot token per call — from the current Slack conversation, or from the agent's active installation when running outside one (workflows, schedules, Studio).

```typescript
import { Agent } from '@mastra/core/agent';
import { slackChannelTools } from '@mastra/connect';

const assistant = new Agent({
  id: 'assistant',
  // ...
  tools: slackChannelTools(),
});
```

Four tools are excluded because their Slack API methods only accept user tokens, which channel apps don't hold: `slack_search_messages`, `slack_search_files`, `slack_create_reminder`, and `slack_set_status` (listed in the exported `SLACK_CHANNEL_TOOLS_EXCLUDED` constant). Requests are pinned to `https://slack.com/api/`. Inside a Slack conversation, calls are checked against the conversation's channel scope (the same `channels`/`channelIds`/`access`/`directMessages` options as `createSlackTools`), so by default the tools stay in the conversation's own channel and can never read other people's DMs with the bot.
