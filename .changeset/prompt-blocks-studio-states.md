---
'mastra': patch
---

Fixed the Studio prompts page replacing the loaded prompts with an error when reloading them failed: it now keeps showing them. An ended session or a removed permission still replaces them, so you can log in again.

Improved the prompt block editor in Studio: it shows the editor's outline while the prompt block loads, instead of a full-page loader, and Publish stays available when the prompt block's versions fail to load.
