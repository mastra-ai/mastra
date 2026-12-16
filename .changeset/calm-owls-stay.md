---
'@mastra/factory': patch
---

Fixed Work's Review sending maintainers' pull requests to Factory's builder: Review now ends with the review it publishes. `source_control_review_change_request` reports the phase outcome itself: an approval, requested changes that send the card back to Building when Factory's own app opened the pull request, or a new "Changes requested from the author" outcome that keeps the card in Review when someone else opened it. Existing projects' Work boards are migrated when their Review still has the default setup.
