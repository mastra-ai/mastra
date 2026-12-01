---
'@mastra/factory': patch
---

Standalone board routes never half-apply a write. Filing or moving a card without a host `boardEngine` answers 503 before writing anything, including when the filing matches an existing source. Approving or dismissing a proposal loads the board registry first, so a failed load leaves the proposal open to retry. An audit failure after a saved edit or deletion is logged, not returned as an error. Assigning a board with the wrong stage count answers `invalid_board_migration_phase` after the existing checks. Decisions name Jira-sourced cards, and the board catalog lists each phase's `agentId`.
