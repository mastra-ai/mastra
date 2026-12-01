---
'@mastra/playground-ui': patch
---

The switch that makes a board phase start on its own now reads "Start automatically", on the board's phase card and in the board editor. Before, the text beside it described the current state ("Started by hand" or "Starts on its own"), which read like a past event rather than what the switch does. `StartsToggle` takes an optional `toggle` text for the switch, which defaults to "Start automatically".
