---
'@mastra/playground-ui': minor
---

Any host can now build Factory's new session page: the "What should we ship?" heading, the composer in its tray, the board's starter cards and the activity band. Before, only deployed Factory had it, and Mastra Platform showed a plain empty chat.

**Added to `@mastra/playground-ui/domains/factory`**

- `DraftStart` lays out the page: a heading, the composer, starter cards under it, and anything you pass as children below.
- `StarterBoard` draws the board's starter cards. Clicking one starts the session with its prompt.
- `FactoryActivityBand` draws the activity band from `useFactoryActivity` in `@mastra/react`. It hides itself when the board has no cards, and leaves out live counts when the host doesn't serve them.
- `SessionView` takes a `draftStart` element. It shows until the session's first message, then the transcript takes over and the thread's composer keeps the focus.

```tsx
<SessionView
  start={start}
  draftStart={
    <DraftStart
      heading={`What should we ship, ${firstName}?`}
      starters={<StarterBoard board={board} starters={starters} now={Date.now()} />}
    >
      <FactoryActivityBand period={period} onPeriodChange={setPeriod} data={activity} />
    </DraftStart>
  }
/>
```
