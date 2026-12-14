---
'@mastra/playground-ui': major
---

Removed the trace panel's side column. Messages are now a tab of the main column, next to Span tree (the default) and Timeline, and feedback opens in a popover from the toolbar.

**Breaking changes**

- Removed `TracePanel.Side`, `TracePanel.SideView`, `TracePanel.SideSkeleton` and `useTracePanelSide`, and the `side` slot of `TracePanel.Body`.
- Removed `TracePanel.SpansToolbar` and `TracePanel.SpanViewSwitch`. `TracePanel.Main` now takes `search`, `spans`, `messages` and `actions` slots and draws the Span tree / Timeline / Messages tabs itself. The Messages tab only shows when `messages` is set.
- Replaced `sideView` / `onSideViewChange` on `TracePanel.Root` with `mainView` / `onMainViewChange` (`'spans' | 'messages'`).
- Added `TracePanel.Feedback` for the toolbar. Put the feedback thread inside it; it mounts only while the popover is open.
- `TracePanel.OpenFullThreadButton` goes in the new `leading` slot of `TracePanel.Messages`, above the first message.
- Replaced the `divided` prop of `DataPanel.Header` with `divider: 'auto' | 'always' | 'none'`. Use `divider="always"` where you passed `divided`.

```tsx
// Before
<TracePanel.Body
  side={
    <TracePanel.Side>
      <TracePanel.SideView value="messages"><TracePanel.Messages /></TracePanel.SideView>
      <TracePanel.SideView value="feedback"><MyFeedback /></TracePanel.SideView>
    </TracePanel.Side>
  }
  main={<TracePanel.Main toolbar={<TracePanel.SpansToolbar search={<TracePanel.Search />} actions={<TracePanel.SpanViewSwitch />} />} spans={<TracePanel.Spans />} />}
/>

// After
<TracePanel.Toolbar>
  <TracePanel.Feedback count={count}>
    <MyFeedback />
  </TracePanel.Feedback>
</TracePanel.Toolbar>

<TracePanel.Body
  main={<TracePanel.Main search={<TracePanel.Search />} spans={<TracePanel.Spans />} messages={<TracePanel.Messages />} />}
/>
```
