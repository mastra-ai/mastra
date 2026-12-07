---
'mastracode': patch
---

The `auto` theme now follows the terminal when it switches between light and dark while Mastra Code is running, for example when the OS changes appearance. Light/dark theme pairs and custom themes without their own background follow too. It also re-checks the background when you resume after Ctrl+Z. Pinned `dark` or `light` themes, `MASTRA_THEME=dark|light`, and custom themes with their own background stay as they are. Terminals that report appearance changes (mode 2031, such as Ghostty, kitty and iTerm2) switch right away. Terminals that don't, such as Zed, switch when you come back to the window.
