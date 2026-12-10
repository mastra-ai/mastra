---
'@mastra/core': patch
---

Fixed the channel reply reminder firing once per server when a run's steps ran on several servers, and firing right after the agent had posted when observational memory is on.

When the run has a memory thread and your storage updates thread metadata atomically (PostgreSQL and LibSQL do), a run now gets one reminder after five minutes without a reply (the default), however many servers run its steps. Otherwise each server keeps its own clock, as before. The reminder is checked when a model step starts, so it is sent at the first step after the five minutes, not at an exact time.
