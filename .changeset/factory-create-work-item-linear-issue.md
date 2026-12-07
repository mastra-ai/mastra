---
'@mastra/factory': patch
---

`factory_create_work_item` now takes an optional `issue` — a Linear issue key (`ENG-123`), UUID or linear.app link. The card is filed linked to that issue with the same source and metadata Linear intake uses, so a later Linear sync updates it instead of filing a duplicate card. If a card already tracks the issue, that card is returned instead. Title and description default to the issue's, and the tool refuses with a clear error when no Linear connection can read the issue.
