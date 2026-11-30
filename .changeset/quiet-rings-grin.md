---
'@mastra/react': patch
---

Fixed `useChat` showing a reply as stopped while its thread stream reconnects after a dropped connection, for example when a phone switches from mobile data to Wi-Fi. The reply keeps showing as running until the reopened stream says whether it is still going, so apps no longer offer to retry a turn the agent is still answering. A reply that ended while the connection was down now shows as finished, and a newer reply that started meanwhile shows as running. A newer reply that took over no longer inherits the tool approvals the interrupted reply waited on, and why the interrupted reply failed shows once, under what it wrote, however many times the stream reopens. A follow-up that fails to send, for example while the phone is offline, no longer shows the reply still being written as stopped.
