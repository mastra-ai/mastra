---
'@mastra/factory': patch
---

Fixed Factory sandbox checkouts failing when the repository already had more than one `credential.helper` value. The GitHub credential helper is now installed with `git config --replace-all`, leaving a single helper in place.
