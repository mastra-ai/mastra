---
'@mastra/playground-ui': patch
---

Fixed copy buttons updating their "copied" state after the component was unmounted. The reset timer is now cleared on unmount, and a copy that finishes after unmount no longer starts one.
