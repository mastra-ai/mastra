---
'@mastra/memory': patch
---

Fixed Observational Memory dropping a message that was saved in the same millisecond as the observation boundary, after the last message that was observed. The message was left out of the next turn, the Observer input, storage-loaded buffering, other threads' context and, with `scope: 'resource'`, the sibling threads the resource strategy loads itself, so it was never observed. A message in the boundary millisecond is now decided by id: an id the record does not list as observed (or that sorts after the thread cursor, when the record lists none) is unobserved. If a record's observed ids were ever lost, a thread-scope pass can re-observe a tied message once, while a resource-scope record with neither ids nor a cursor still drops it, as before.
