---
'@mastra/slack': minor
---

Added support for connecting a group to Slack. Call `slack.connect({ id: 'launchTeam', name: 'Launch team' })` with a registered group ID. The provider creates a Slack app with persona posting enabled, so each agent replies under its own name and icon.
