---
'@mastra/factory': patch
---

Slack mentions from people who have not connected their account are no longer lost. The agent remembers the mention (for up to 24 hours), the Connect card says it will pick the message up, and the mention runs automatically as soon as the person finishes connecting. Previously they had to mention the agent again after connecting, and a plain reply like "I'm in" was silently ignored.
