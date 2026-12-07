---
'@mastra/playground-ui': minor
---

Added a `Hypnogram` chart to the design system, and redrew the Factory card's Moves graph with it.

**Hypnogram**

A sleep-chart style timeline: one row per lane, blocks in soft tinted containers, and moves drawn as bands that blend from one lane's colour to the next. Blocks can be solid or hatched, end as a point, carry a live pulse or open marker, and show a break when the host drew them shorter than their real length. Hovering lights up the whole lane and can show a tooltip that follows the cursor. It is built from small parts you compose yourself.

```tsx
import {
  Hypnogram,
  HypnogramLaneLabels,
  HypnogramPlot,
  HypnogramAxis,
  HypnogramLegend,
  HypnogramLegendItem,
} from '@mastra/playground-ui/components/Hypnogram';

<Hypnogram lanes={lanes} segments={segments} active={active}>
  <HypnogramLaneLabels>{lane => lane.label}</HypnogramLaneLabels>
  <HypnogramPlot onScrub={setActive} tooltip={at => formatTime(at)} />
  <HypnogramAxis ticks={ticks} />
  <HypnogramLegend>
    <HypnogramLegendItem fill="hatched">Parked</HypnogramLegendItem>
  </HypnogramLegend>
</Hypnogram>;
```

**Factory Moves graph**

- Each phase keeps its own colour, and every move joins the previous block to the next one.
- Time spent in a phase where no agent runs is hatched, with a legend explaining it.
- A card that finished in Done or Canceled ends on a dot instead of a bar that keeps growing.
- A very long wait (for example, days in the backlog) is shortened and marked with a break, so the rest of the history stays readable.
- Hovering shows the exact time under the cursor in a tooltip.
- The time axis shows clock times, weekdays or dates depending on how long the history is.
