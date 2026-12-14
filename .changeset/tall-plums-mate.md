---
'@mastra/memory': patch
---

Fixed the recall tool loading a whole thread into memory when the cursor message id is not found. A missing cursor now fails immediately with "Could not resolve cursor message" instead of reading every message of the thread (or of up to 100 threads of the resource), which could exhaust the heap on large threads.
