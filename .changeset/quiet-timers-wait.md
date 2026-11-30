---
'@mastra/temporal': patch
---

`.sleep()` and `.sleepUntil()` now keep the step id you pass in their options and show up in the workflow's step results. Before, a custom id such as `.sleep(5000, { id: 'delay' })` was replaced by a generated id, and a sleeping run showed no step while it waited or after the wait ended. Fixes #31056

Write the id as a string in the workflow file, inline or in a `const` declared at the top level of the file. An id imported from another module keeps the generated id.

While the timer runs, the run's live status lists the sleep as `waiting`. When it fires, the step is `success`, with the input passed through as its output. Workflow runs started before the upgrade replay unchanged. Rebuild and restart the Worker to pick up the fix.
