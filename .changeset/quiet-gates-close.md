---
'@mastra/factory': patch
---

Board rules now decide every pull request close on an issue's card. The default "Issues whose pull request closed unmerged go back to Intake" rule only acts on the pull request the card works on, so an outside author closing a linked pull request nobody picked leaves the card where it is. Existing projects get the same condition added to their close rules once, where admins can see and edit it. Pull request openings no longer carry a separate check for someone else's pull request on the card: the "Pull requests a card's session opens go to Review" rule decides it. Cards no longer get the unused `autoStartCandidate` stamp.

Runs and wakes that older releases queued with the old outside-author marker are no longer held for a person: the project's intake rules (`actor.trusted`) decide outside authors' pull request events.
