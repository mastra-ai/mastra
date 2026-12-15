---
'@mastra/playground-ui': minor
---

The board's run queue indicator now shows how many runs are going as well as how many wait, and lists the runs going with a link to each card. It reads the project-wide counts, so it works on hosts that report no run slots, such as Mastra Platform. Before, it showed nothing while no run waited. Slot usage on the current server still shows in the menu when the host reports it.

`RunQueueMenu` takes `runningCount` and a `running` list of runs going, in place of the `running` text it appended to its label:

```tsx
// Before
<RunQueueMenu queuedCount={3} running=", 2 running on this server" replies={replies} automated={automated} />

// After
<RunQueueMenu runningCount={2} running={runsGoing} queuedCount={3} replies={replies} automated={automated} />
```
