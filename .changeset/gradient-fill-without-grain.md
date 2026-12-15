---
'@mastra/playground-ui': minor
---

Removed the grain texture from the decorative tinted fill, so it renders as a flat gradient like the rest of the UI. The component is renamed to match.

**Renamed in `@mastra/playground-ui/components/GrainFill`**

- `GrainFill` is now `GradientFill`, imported from `@mastra/playground-ui/components/GradientFill`. Its props are unchanged. `GrainFillProps`, `GrainFillSize` and `GrainFillTone` are now `GradientFillProps`, `GradientFillSize` and `GradientFillTone`.

  ```tsx
  // Before
  import { GrainFill } from '@mastra/playground-ui/components/GrainFill';
  <GrainFill tone="success" width={464} height={200} />;
  // After
  import { GradientFill } from '@mastra/playground-ui/components/GradientFill';
  <GradientFill tone="success" width={464} height={200} />;
  ```
