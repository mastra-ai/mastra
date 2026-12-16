---
'@mastra/playground-ui': minor
---

Moved component prop types into the files of the components that use them, so there are no more props-only files.

- `ComboboxPickerProps` (exported with `Combobox`) replaces `PickerTriggerProps` for the dataset, agent and workflow pickers and their loading and error states.
- `CostCellProps` and `TokensCellProps` replace `UsageCellProps`: type a cost cell's props as `CostCellProps` and a tokens cell's as `TokensCellProps`.
- `listSearchProps` is still exported from `SearchInput`, unchanged.
- The `*-props` files are gone, so deep imports from them (for example `@mastra/playground-ui/domains/datasets/components/picker-trigger-props`) no longer resolve. Import from the component or domain entry points instead (`@mastra/playground-ui/components/Combobox`, `@mastra/playground-ui/components/SearchInput`, `@mastra/playground-ui/domains/experiments`, `@mastra/playground-ui/domains/prompt-blocks`).
- `boardPropertiesMenuProps` is no longer exported. Render `FactoryBoardViewControls`, which builds the properties menu from the board view itself, instead of spreading `boardPropertiesMenuProps(view, fields, currentUserId)` into `BoardViewControls`.

```ts
// Before
import type { PickerTriggerProps } from '@mastra/playground-ui/domains/datasets';
// After
import type { ComboboxPickerProps } from '@mastra/playground-ui/components/Combobox';
```
