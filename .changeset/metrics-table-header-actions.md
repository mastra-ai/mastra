---
'@mastra/playground-ui': minor
---

Added a slot for your own controls next to each column header in dashboard tables, for example a column settings button in a widget editor's table preview. Nothing changes when you don't use it.

**Table widgets:** pass `columnActions` to `StatelessWidget` (or a widget kind's component). It is called with each column's id; return `undefined` to leave a column without a control. Other widget kinds ignore it.

```tsx
<StatelessWidget
  {...widgetProps}
  columnActions={columnId => (
    <Button variant="ghost" size="icon-sm" aria-label={`${labels[columnId]} settings`} onClick={() => openSettings(columnId)}>
      <IconSettingsSliderHor />
    </Button>
  )}
/>
```

**MetricsTable:** each column takes `headerActions`. The control sits after the header label, or before it in an `end`-aligned column so the label stays lined up with the numbers below. Clicking it never sorts the column, and a small icon button keeps the header row's height. Give the control an accessible name that names its column.
