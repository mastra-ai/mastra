---
'@mastra/playground-ui': minor
---

Removed `DateRangeTimeline`, the slider for picking a date range by dragging its ends. No Mastra app uses it anymore. Use `DateTimeRangePicker`, the date range menu Studio and Platform already use.

**Removed from `@mastra/playground-ui`**

- `DateRangeTimeline`, `getDateRangeBounds` and `clampDateRangeToBounds`
- The `DateRangeValue`, `DateRangeBounds` and `DateRangePartial` types

`DateTimeRangePicker` works with `Date` objects instead of date strings. It has no replacement for dragging and zooming, or for `max`: to set a latest date, check the range in `onDateRangeChange`. That range can also come without an end, when only a start day is picked. The example offers only a custom range, like the slider did. To offer presets too, drop `presets` and handle `onPresetChange` and `onDateChange`.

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
  presets={['custom']}
  dateFrom={from}
  dateTo={to}
  minDate={new Date(2026, 9, 1)}
  onDateRangeChange={(nextFrom, nextTo) => {
    if (!nextFrom || !nextTo || nextTo >= new Date(2027, 0, 1)) return;
    setFrom(nextFrom);
    setTo(nextTo);
  }}
/>
```
