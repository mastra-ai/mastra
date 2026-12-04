---
'@mastra/playground-ui': minor
---

Added `IconPicker` and `IconTile` so a host can let users give an entity an icon and a color, store it as two slugs (`{ name, color }`), and render any stored value safely, including one this version does not know.

```tsx
import {
  IconPicker,
  IconPickerContent,
  IconPickerGrid,
  IconPickerHeader,
  IconPickerColors,
  IconPickerSearch,
  IconPickerTrigger,
  IconTile,
  parseIconAppearance,
} from '@mastra/playground-ui/components/IconPicker';

const icon = parseIconAppearance(board.icon); // unknown name → undefined, unknown color → neutral

<IconTile appearance={icon} fallback={<IconKanbanView />} />;

<IconPicker value={icon} onValueChange={next => saveBoard({ icon: next })} fallback={<IconKanbanView />}>
  <IconPickerTrigger label="Board icon" />
  <IconPickerContent>
    <IconPickerHeader>
      <IconPickerSearch />
      <IconPickerColors />
    </IconPickerHeader>
    <IconPickerGrid />
  </IconPickerContent>
</IconPicker>;
```
