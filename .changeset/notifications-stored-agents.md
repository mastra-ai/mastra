---
'@mastra/core': patch
---

Fixed notifications not reaching stored agents after a restart. The notification dispatcher and inbox tool now look up agents the same way server handlers do, so agents created in the editor receive notifications even before they have been loaded in the current process.
