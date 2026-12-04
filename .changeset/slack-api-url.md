---
'@mastra/slack': patch
---

Slack app setup now honors `SLACK_API_URL`. Manifest, token rotation and OAuth calls used to go to slack.com even when `SLACK_API_URL` sent message traffic elsewhere. Now everything goes to the same host, so GovSlack and local Slack emulators work end to end.
