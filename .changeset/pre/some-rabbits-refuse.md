---
"@mastra/playground-ui": minor
---

The Factory session header now names the agent working the card, in a tab hanging under the phase pill, in place of the time spent in that phase. The tab joins the pill with inverted corners, like the notches on mastra.ai. A card waiting in a phase or done shows no tab. The time in each phase stays in the session panel's phase timeline.

`CardStageBar` takes the agent's name in `agent`; its `enteredAt` and `elapsed` props are removed:

```tsx
// Before
<CardStageBar current={planning} track={track} enteredAt={enteredAt} elapsed={elapsedLabel} onMove={move} />

// After
<CardStageBar current={planning} track={track} agent="Code agent" onMove={move} />
```
