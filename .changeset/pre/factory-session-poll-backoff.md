---
'@mastra/factory': patch
---

Fixed Factory UI polling session state every second forever while the live stream was down. Polling now backs off (1s, 2s, 4s … up to 30s) until the stream reconnects, which cuts battery and network use on mobile.
