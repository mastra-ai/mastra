---
'@mastra/factory': patch
---

Slack mentions from people who have not connected their account are no longer lost. The Connect card the agent replies with now says it will pick the message up, and connecting from its button runs that message automatically. Previously people had to mention the agent again after connecting, and a plain reply like "I'm in" was silently ignored. The message only runs when it was written by the account that just connected and is less than a day old.
