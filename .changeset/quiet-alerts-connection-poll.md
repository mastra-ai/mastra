---
'@mastra/factory': patch
---

Stopped the Alerts connection poll from logging an error every 20 seconds when the Factory is not connected to Platform Alerts. A 404 "not connected" answer from `GET /v1/server/alerts/connection` is now treated as expected and stays silent; 500s and other failures still log and throw.
