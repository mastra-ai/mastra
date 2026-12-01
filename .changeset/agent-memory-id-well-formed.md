---
'@mastra/core': patch
---

Reject agent memory thread and resource IDs that contain a lone UTF-16 surrogate. Such an ID made a derived-ID encoder throw `URIError: URI malformed`, which surfaced as an HTTP 500. The resolved identity is now validated at the end of agent scope resolution, and a direct runtime identity is validated at the single thread-key constructor behind `generate`, `stream`, `sendSignal`, `queueSignal`, `sendMessage`, `queueMessage` and `subscribeToThread`. Malformed IDs now fail as a client error (HTTP 400) on both paths — including the public signal route — instead of the former URI-error HTTP 500, without changing how well-formed IDs, including non-BMP characters, are used.

Fixes #31726.
