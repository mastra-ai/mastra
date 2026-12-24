---
'@mastra/core': minor
---

Added a `durableState` argument to every processor method, for values a processor needs for the whole run.

A processor's `state` lives in the process that runs it. A durable agent can run a later step in another process, and a resumed run can continue in one, where `state` starts empty. `durableState` is saved after each step and restored wherever the next step runs, on every engine, including a plain agent's run that's approved after it suspended.

**Before**

```ts
class WordCounter implements Processor {
  id = 'word-counter';

  async processOutputStream({ part, state }) {
    state.wordCount ??= 0; // starts over when a step runs in another process
    if (part.type === 'text-delta') state.wordCount += part.payload.text.split(/\s+/).filter(Boolean).length;
    return part;
  }
}
```

**After**

```ts
class WordCounter implements Processor {
  id = 'word-counter';

  async processOutputStream({ part, durableState }) {
    durableState.wordCount ??= 0; // the whole run's count, in every process
    if (part.type === 'text-delta') durableState.wordCount += part.payload.text.split(/\s+/).filter(Boolean).length;
    return part;
  }
}
```

**Rules**

- JSON values only: plain objects, arrays, strings, finite numbers, booleans and `null`. Anything else fails the run, with or without a durable agent.
- It's saved in the run's workflow storage, so keep secrets and personal data out of it.
- It's read-only while a tool call runs, in `processToolResult` and in `processOutputStream` for the tool call's chunks.
- Processors that share an id share one `durableState`.

Keep caches and live objects, such as clients, timers and open streams, in `state`, and rebuild them when `state` is empty.
