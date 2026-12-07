---
'@mastra/factory': minor
'@mastra/playground-ui': patch
---

Removed the retired `joinClosedIssue` field from intake rules. The intake rules API no longer returns it and refuses it on create and update (`422 invalid_intake_route`). Rules that joined a pull request to the card of the issue it closes are switched off once and lose the join, so they read as the plain pull request rule they otherwise are; pull requests already link to that card on their own. Each one an admin had changed and still had switched on is named in the project's intake decision log.

Runs and wakes that older releases queued with the old outside-author marker are no longer held for a person: the project's intake rules (`actor.trusted`) decide outside authors' pull request events.
