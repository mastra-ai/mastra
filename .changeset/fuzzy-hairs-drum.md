---
'@mastra/core': patch
---

Fixed the channel reply reminder firing once per server when a run's steps ran on several servers, and firing right after the agent had posted when observational memory is on.

When the run has a memory thread, its servers now share one clock. With storage that updates thread metadata atomically (PostgreSQL and LibSQL do), a run gets one reminder after five minutes without a reply (the default), however many servers run its steps. With other storage, two servers that start a step at the same moment can still each send one. Without a memory thread, each server keeps its own clock, as before. The reminder is checked when a model step starts, so it is sent at the first step after the five minutes, not at an exact time.
