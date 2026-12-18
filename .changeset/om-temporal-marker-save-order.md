---
'@mastra/core': patch
---

Fixed `MessageList` input and response drains returning messages in insertion order instead of list order. Observational Memory temporal-gap markers now reach the save boundary before the user messages they precede, matching the order returned when reading the list.
