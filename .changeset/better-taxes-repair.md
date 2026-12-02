---
'@mastra/code-sdk': patch
---

Run the Mastra Code evented experiment on the native agent engine while keeping the same environment variable and setting. New evented runs use workflow storage version 2; runs created before the switch keep the version they were stored with. Set `MASTRACODE_EVENTED_STORAGE_VERSION=1` to store new evented runs with version 1 instead. Hosts can set both in code with the new `experimentalAgent` and `eventedStorageVersion` options, which take precedence over the environment variables.
