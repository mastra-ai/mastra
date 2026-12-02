---
'@mastra/core': patch
'@mastra/server': patch
---

Reject agent memory thread and resource IDs that contain a lone UTF-16 surrogate. Such an ID made a derived-ID encoder throw `URIError: URI malformed`, which surfaced as an HTTP 500.

In `@mastra/core`, the resolved identity is validated at the end of agent scope resolution, and a direct runtime identity is validated at the single thread-key constructor behind `generate`, `stream`, `sendSignal`, `queueSignal`, `sendMessage`, `queueMessage` and `subscribeToThread`.

In `@mastra/server`, the shared effective thread/resource ID getters now validate the selected ID after reserved-context precedence and before any memory ownership lookup. This rejects the malformed ID before a memory adapter can encode it, so `generate`, `stream`, `sendSignal` and the sibling effective-ID routes return HTTP 400 on both paths — including the public signal route — instead of the former URI-error HTTP 500.

Well-formed IDs, including non-BMP characters, are unchanged.

Fixes #31726.
