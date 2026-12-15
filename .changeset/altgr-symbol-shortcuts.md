---
'@mastra/playground-ui': patch
---

Fixed symbol shortcuts like `[` (toggle the sidebar) not working on keyboard layouts that type the symbol with AltGr or Option, such as German (Option+5 on macOS, AltGr+8 on Windows). Typing the symbol in a text field still only types it. Ctrl and Ctrl+Alt without AltGr still don't trigger plain symbol shortcuts.
