---
'@mastra/factory': patch
---

Factory sessions on Mastra Platform can now push commits that change files under `.github/workflows/`. GitHub rejected these pushes with "refusing to allow a GitHub App to create or update workflow … without `workflows` permission", even when the GitHub App had that permission, because Factory didn't include it when requesting repository tokens. Factory now requests `workflows: write` along with its other repository permissions. If an installation hasn't accepted the `workflows` permission yet, Factory requests the token again without it, so repository access keeps working there.
