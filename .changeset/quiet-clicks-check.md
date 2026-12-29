---
'@mastra/factory': patch
---

Fixed Slack approval cards so only people allowed to message a session can answer them. Before, anyone who could see the card could approve or deny a tool call, even without a linked account or in someone else's private session.

A person with no linked account now gets a private prompt to connect, and the card keeps waiting. An approved call runs as the person who approved it. Setups without account linking work as before.
