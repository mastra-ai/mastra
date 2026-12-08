---
'@mastra/factory': patch
---

`factory_create_work_item` now takes an optional `issue`: a GitHub or GitLab issue link, or a Linear issue link, key (`ENG-123`) or UUID. The card is filed under the same source and metadata that provider's intake uses, so a later sync of the issue updates that card instead of filing a duplicate. If a card already tracks the issue, that card is returned unchanged. Title and description default to the issue's. The tool refuses, filing nothing, when the issue can't be read, isn't in a connected repository or workspace, or is a pull request.

```json
{ "name": "factory_create_work_item", "arguments": { "issue": "https://github.com/acme/app/issues/42" } }
```
