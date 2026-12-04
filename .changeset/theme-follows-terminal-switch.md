---
'mastracode': patch
---

The `auto` theme now follows the terminal when it switches between light and dark while Mastra Code is running, for example when the OS changes appearance. Light/dark theme pairs and custom themes without their own background follow too. It also re-checks the background when you resume after Ctrl+Z. Pinned `dark` or `light` themes, `MASTRA_THEME=dark|light`, and custom themes with their own background stay as they are. Live switching needs a terminal that reports appearance changes (mode 2031).
