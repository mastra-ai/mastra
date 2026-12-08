---
'@mastra/playground-ui': patch
---

Added a **Tools** section to a working phase's settings in the Factory board editor. Turn on **Opens change requests** in a phase, and sessions open pull requests and merge requests only for cards in a phase that has it on (a card that already has a change request, a pull request's own card and a change request in another repository aren't restricted). Under **Exit tool**, **Approved →** picks the outcome an approved call reports or leaves it to the call or the agent (**Call or agent names it**), and **Refused →** picks the outcome a refused call reports or keeps the card in the phase so the agent revises.
