---
'@mastra/factory': patch
---

Pull requests opened by a Factory card run now credit and assign the person who started the work. Before, a Factory-scoped stage session opened them as the Factory itself, so they showed `Opened by @factory-project:<id>` and had no assignee. The PR now names the last person who moved the card, or the person who created it, and assigns them; the `gh pr create --assignee` hint names the same person.
