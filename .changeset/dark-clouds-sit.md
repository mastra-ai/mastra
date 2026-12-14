---
'mastra': patch
---

Improved the sign-in output of `mastra auth login` and project creation. It now shows one link and one clear next step, without error messages from the system's browser opener. When no browser can open, such as on a remote Linux machine, the CLI asks you to open the link yourself.
