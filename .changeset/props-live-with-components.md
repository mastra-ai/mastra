---
'@mastra/playground-ui': minor
---

Moved component prop types into the files of the components that use them, so there are no more props-only files.

- `ComboboxPickerProps` (exported with `Combobox`) replaces `PickerTriggerProps` for the dataset, agent and workflow pickers and their loading and error states.
- `CostCellProps` and `TokensCellProps` replace `UsageCellProps`.
- `listSearchProps` is still exported from `SearchInput`, unchanged.
- `boardPropertiesMenuProps` is no longer exported.

```ts
// Before
import type { PickerTriggerProps } from '@mastra/playground-ui/domains/datasets';
// After
import type { ComboboxPickerProps } from '@mastra/playground-ui/components/Combobox';
```
