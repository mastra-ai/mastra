---
'@mastra/factory': minor
---

Added standalone route classes for the board catalog, work items, and live state (decisions and the run queue). They need only Factory storage, so another server can mount them.

Board phases can now name the agent that works them. A phase whose `agentId` is not Factory's own `code-agent` needs no skill: a card arriving there queues a run from the phase's instructions. That run starts when a person moves the card there or approves it, and starts on its own only when the phase sets `autoStart`. Such a phase can also set a `goal` without a skill. The board catalog lists each phase's `agentId` and `goal`, so a host that runs its own agents can tell which phases are its to work. Factory itself still runs every queued run on `code-agent`.

```ts
defineBoard({
  id: 'triage',
  name: 'Triage',
  initialPhase: 'inbox',
  phases: {
    inbox: { name: 'Inbox', kind: 'resting', nextPhases: ['fixing'] },
    fixing: {
      name: 'Fixing',
      kind: 'working',
      runner: { agentId: 'triage-agent', instructions: 'Reproduce the bug and open a pull request.' },
      nextPhases: ['done'],
    },
    done: { name: 'Done', kind: 'terminal' },
  },
});
```
