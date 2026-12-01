---
'@mastra/core': patch
---

Durable agents now reject `resume()` and `resumeStream()` calls whose data fails the suspended tool's `resumeSchema` (`AGENT_RESUME_INVALID_DATA`) or whose `toolCallId` names no suspended tool call (`AGENT_RESUME_TOOL_CALL_NOT_SUSPENDED`). The run stays suspended, so a corrected retry still resumes it. Warm resumes check the tools rebuilt for the resuming call, and cold resumes check the tools the run registered.
