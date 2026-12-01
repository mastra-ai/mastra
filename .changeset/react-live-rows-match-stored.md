---
'@mastra/react': patch
---

Fixed live chat rows not matching the saved thread when a message or signal arrives while the agent is replying. Previously the rest of the reply could jump into a new row below the message, persisted signals stayed hidden until reload, and an empty data row could linger, so the conversation reshuffled when history loaded. Each run's reply now keeps receiving its own content until the step ends, signals get their own row like in storage, and delivery-only signals get none.
