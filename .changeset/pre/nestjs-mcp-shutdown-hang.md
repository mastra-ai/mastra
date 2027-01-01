---
'@mastra/nestjs': patch
---

Fixed NestJS shutdown stalling after an MCP client disconnects early. The disconnected request was counted as active until the shutdown timeout, which is 30 seconds by default.
