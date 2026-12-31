---
'@mastra/playground-ui': minor
---

Removed `DateRangeTimeline`, the slider for picking a date range by dragging its ends. No Mastra app uses it anymore. Use `DateTimeRangePicker`, the date range menu Studio and Platform already use.

**Removed from `@mastra/playground-ui`**

- `DateRangeTimeline`, `getDateRangeBounds` and `clampDateRangeToBounds`
- The `DateRangeValue`, `DateRangeBounds` and `DateRangePartial` types

`DateTimeRangePicker` works with `Date` objects instead of date strings, and there is no built-in replacement for dragging or zooming.

```tsx
// Before
<DateRangeTimeline
  value={{ from: '2026-12-01', to: '2026-12-15' }}
  min="2026-10-01"
  max="2026-12-31"
  onCommit={range => setRange(range)}
/>

// After
<DateTimeRangePicker
  preset="custom"
  dateFrom={from}
  dateTo={to}
  minDate={new Date(2026, 9, 1)}
  onDateRangeChange={(nextFrom, nextTo) => {
    setFrom(nextFrom);
    setTo(nextTo);
  }}
/>
```
