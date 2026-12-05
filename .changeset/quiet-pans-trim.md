---
'@mastra/playground-ui': patch
'@mastra/agent-builder': patch
'@mastra/deployer': patch
'@mastra/temporal': patch
'@mastra/voice-google-gemini-live': patch
'mastracode': patch
---

Removed dependencies that these packages declared but never imported, so installing them pulls in fewer packages.
