---
'@mastra/memory': patch
---

Fixed Observational Memory dropping a thread's earliest messages before its first observation. The first read's token limit now applies only to messages saved before Observational Memory started on the thread. Messages from the live conversation reach the prompt or the Observer, even after a large answer or many ordinary turns. Threads with long history from before Observational Memory was turned on keep their limited first read.
