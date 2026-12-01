---
'@mastra/factory': patch
---

Board rules now make every call about where pull request events move a card. Factory no longer runs hidden checks of its own on top of them.

**What changed**

- Rules can test two new facts on pull request events: whether the person behind the event has write access to the repository (or is Factory), and whether the pull request is the one the card works on.
- The built-in Work rules for opened pull requests, pushes and review requests check write access in their conditions, so the board shows the protection. Someone without write access still can't start a review run on their code.
- Existing projects keep their protection. The next time Factory reads an older project's rules, it adds the hidden outside-author check to the conditions of the rules that relied on it.
- The "Let outside authors match" option is gone. You can now see and edit the protection in each rule's conditions.

**Custom boards**

A custom board with its own pull request review phase only moves cards when a pull request opens, gets new commits or gets a review request if you add rules for those events. Merges and closes still work without extra rules.
