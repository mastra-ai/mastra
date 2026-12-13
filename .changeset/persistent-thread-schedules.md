---
'@mastra/code-sdk': minor
'mastracode': patch
---

Local `/schedules` and agent schedules now survive restarts. They keep their ID, cadence, source, and pause state on the thread. Only the selected thread runs schedules. Returning to a thread resumes at the next clock boundary without replaying missed fires. Windows on the same thread share a claim for each fire. Schedules that use prompt files or scripts run only in the local profile that authorized their creation.
