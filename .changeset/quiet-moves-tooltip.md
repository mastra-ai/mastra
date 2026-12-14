---
'@mastra/playground-ui': patch
---

Simplified the Factory moves chart. The `Moves` heading, the readout beside it and the key under the chart are gone: hovering a stay now shows its phase, how long the card stayed there and whether an agent worked it, all in the tooltip. Stepping through the chart with the arrow keys shows the same tooltip on the selected stay, and screen readers now hear whether an agent worked it.

`MovesGraphLabels` no longer takes `start`, since nothing shows "Since …" anymore. Drop it from your labels:

```tsx
// Before
const labels: MovesGraphLabels = { elapsed, moment, start };

// After
const labels: MovesGraphLabels = { elapsed, moment };
```
