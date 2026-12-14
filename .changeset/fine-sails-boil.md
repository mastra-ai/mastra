---
'@mastra/playground-ui': major
---

Reworked the trace panel layout. The trace's entity, status and stats now sit at the top right of the header, the trace actions sit in a toolbar under it, and scores open in a popover from that toolbar instead of a side column tab.

**Breaking changes**

- Removed `TracePanel.Summary` and `TracePanel.SummarySkeleton`. Pass `TracePanel.Meta` to the new `meta` slot of `TracePanel.Header`, and use `TracePanel.MetaSkeleton` while loading.
- Renamed the `summary` slot of `TracePanel.Frame` to `toolbar`. Fill it with `TracePanel.Toolbar`.
- Removed the `scores` side view. Render scores inside `TracePanel.Scores` in the toolbar instead. `TracePanel.ScoreButton` goes in its `action` slot.

```tsx
// Before
<TracePanel.Frame
  header={<TracePanel.Header title={<TracePanel.TraceId />} actions={<><TracePanel.ScoreButton /><TracePanel.CloseButton /></>} />}
  summary={<TracePanel.Summary entity={<TracePanel.Entity />} status={<TracePanel.Status />} stats={<TracePanel.Stats />} />}
  body={<TracePanel.Body side={<TracePanel.Side><TracePanel.SideView value="scores"><MyScores /></TracePanel.SideView></TracePanel.Side>} main={main} />}
/>

// After
<TracePanel.Frame
  header={
    <TracePanel.Header
      title={<TracePanel.TraceId />}
      meta={<TracePanel.Meta entity={<TracePanel.Entity />} status={<TracePanel.Status />} stats={<TracePanel.Stats />} />}
      actions={<TracePanel.CloseButton />}
    />
  }
  toolbar={
    <TracePanel.Toolbar end={<TracePanel.DownloadButton onDownload={download} />}>
      <TracePanel.Scores count={total} action={<TracePanel.ScoreButton />}>
        <MyScores />
      </TracePanel.Scores>
    </TracePanel.Toolbar>
  }
  body={<TracePanel.Body main={main} />}
/>
```
