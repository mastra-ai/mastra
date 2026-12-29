---
'@mastra/playground-ui': minor
---

Improved the phase headers of Factory boards. Each phase's icon, name and card count now sit in one small pill in the phase's color, and the list and the columns show the same one. Before, the list drew a gradient across its whole header. In the list, the arrow that collapses a phase now follows the pill.

If you build your own board from `@mastra/playground-ui/domains/factory`:

- Added `PhaseHeadingPill` and `PhaseTaskCount`.
- `BoardColumnHeader` takes `count` instead of `badge`.
- Removed `BoardColumnTaskBadge` (use `PhaseTaskCount`), `laneHeaderTintClass` and `BOARD_LIST_GROUP_HEADER_SURFACE_CLASS` (use `PhaseHeadingPill`).
