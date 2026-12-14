---
'@mastra/agent-browser': minor
---

Browser agents now need fewer model turns per task. Each page action used to take two turns, the action and then `browser_snapshot` to see the result. It now takes one, and `browser_batch` fits several actions in one. `FirecrawlBrowser` and `PlatformBrowser` are built on `AgentBrowser`, so they get this too.

- **Snapshots in action results:** `browser_click`, `browser_type`, `browser_goto` and the other tools that act on the page now return a fresh snapshot of interactive elements with their result. Agents can use those refs for the next step without calling `browser_snapshot` first. Set `snapshotAfterAction: false` to keep the previous behavior.
- **New `browser_batch` tool:** runs up to 20 click, type, press, select, hover, scroll, wait and goto steps in order in one call. It stops at the first error, skips later ref steps once a step moves to a new page, and returns one snapshot at the end.

  ```text
  { "steps": [
    { "action": "type", "ref": "@e4", "text": "Ada Lovelace" },
    { "action": "type", "ref": "@e5", "text": "ada@example.com" },
    { "action": "click", "ref": "@e9", "waitUntil": "load" }
  ] }
  ```

- **Shorter waits:** `browser_wait` with no ref and no timeout now waits for the page to load (up to 5 seconds) instead of sleeping for 30. A timeout without a ref pauses for at most 10 seconds. Element actions now time out after 5 seconds by default instead of 30; navigation keeps 30 seconds and has its own `navigationTimeout` option.

  ```typescript
  const browser = new AgentBrowser({
    timeout: 5000, // element actions
    navigationTimeout: 30000, // goto, back and waitUntil
    snapshotAfterAction: true,
  });
  ```
