---
'@mastra/factory': patch
---

Fixed Factory reviewing a pull request only once when someone else opened it for a card's issue (a pull request that says `Fixes #123`). When the review asked for changes, the card went back to Building, where no session can push to the author's branch. The author's next pushes were never reviewed, and asking the review session to look again was refused. The card now stays in Review, so a push by someone with write access is reviewed again, as it already is for a pull request with its own card. A pull request the card's own sessions opened still goes back to Building for the fix.
