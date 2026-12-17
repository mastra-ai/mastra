---
'@mastra/core': patch
---

**Agents called from a tool no longer pick up the caller's memory.** When a tool runs another agent with the request context it was given, the agent no longer reads the calling run's thread unless it gets memory options of its own. The caller's working memory stays out of its prompt, which was already the case for durable agents. An agent without memory still takes its thread from the request context, so `MessageHistory` and other memory processors given to it directly keep working, now on durable agents too.

**A run's processors see the run's own thread after its tools finish.** A tool that changes `MastraMemory` on the request context, for example by running another agent on a thread of its own, no longer leaves the calling run's memory processors and its saves pointed at that thread. The run's memory context comes back once its last running tool finishes, so an agent called next to a quick sibling tool keeps its own thread until it is done.
