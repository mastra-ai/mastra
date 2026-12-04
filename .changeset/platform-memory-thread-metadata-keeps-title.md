---
'@mastra/platform': patch
---

Fixed `PlatformMemory.updateThreadMetadata` undoing a thread rename made while it ran. It saved the whole thread it had read, old title included. It now sends only the merged metadata, and returns `null` for a thread deleted after the read.
