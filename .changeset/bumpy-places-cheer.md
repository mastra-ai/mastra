---
'@mastra/playground-ui': patch
'@mastra/factory': patch
---

Removed the "Skips outside authors' pull requests (older rule)" note and its "Let outside authors match" button from Factory board rules. That protection is now an ordinary, editable condition on each rule. The warning on a rule that acts on pull request events now offers "Add: Only people with write access".
