---
'@mastra/playground-ui': minor
---

Removed workflow components that Studio and Platform no longer render.

**Removed**

From `@mastra/playground-ui/domains/workflows/workflow/*`:

- `WorkflowRunOptions` (`workflow-run-options`): render `WorkflowDebugModeSwitch` from `@mastra/playground-ui/domains/workflows/workflow/workflow-debug-mode-switch` instead. It was the only thing `WorkflowRunOptions` rendered.
- `WorkflowStepsStatus` (`workflow-steps-status`), `WorkflowStatus` (`workflow-status`) and `WorkflowCard` (`workflow-card`): no replacement. Render step results with your own components.
- `WorkflowMapConfigDialog` (`workflow-map-config-dialog`): no replacement. Show the map config in your own `Dialog`.

Elsewhere:

- `WorkflowEntityHeader` (`@mastra/playground-ui/domains/workflows/components/workflow-entity-header`): no replacement. Build the header from `useWorkflow()` (`@mastra/react/hooks/workflows`) and `Badge`.
- `EntityHeader` (`@mastra/playground-ui/components/EntityHeader`): no replacement. Use `Txt` and `Icon` for a title row.
- `CheckIcon` (`@mastra/playground-ui/icons/CheckIcon`) and `CrossIcon` (`@mastra/playground-ui/icons/CrossIcon`): use `IconCheckmark2Medium` and `IconCrossMedium`.

```tsx
// Before
import { CheckIcon } from '@mastra/playground-ui/icons/CheckIcon';
import { CrossIcon } from '@mastra/playground-ui/icons/CrossIcon';

// After
import { IconCheckmark2Medium, IconCrossMedium } from '@mastra/playground-ui/icons/central';
```
