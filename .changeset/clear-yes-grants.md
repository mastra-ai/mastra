---
'@mastra/code-sdk': patch
'mastracode': patch
---

Fixed folder access requests in Mastra Code being granted by any answer that starts with "y", such as "you can't have that". Only **Yes**, or typing `yes`, `y` or `approve`, now grants access. Any other answer denies it, and the agent sees what you wrote.
