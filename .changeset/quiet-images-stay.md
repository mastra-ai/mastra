---
'@mastra/memory': patch
---

Fixed `observeAttachments: 'auto'` sending images and files to a text-only observer when the observer model is a fallback list. Attachments now reach the observer only when every model in the list accepts them.
