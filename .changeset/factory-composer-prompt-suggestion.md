---
'@mastra/factory': minor
---

After each reply, the session composer now shows the message you're likely to send next as its placeholder. Press Tab in the empty composer to fill it in, then edit or send it.

A low-cost model writes it once the reply has ended, so it never delays the reply. Only replies to a person's message get one: runs started by board automation or webhooks, and conversations in Slack, make no extra model call.
