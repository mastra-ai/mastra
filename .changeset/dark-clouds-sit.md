---
'mastra': patch
---

Improved the sign-in output of `mastra auth login` and project creation. It now shows one link and one clear next step, without error messages from the system's browser opener. On machines with no browser, such as over SSH, the CLI asks you to open the link instead of trying to open a browser first.
