---
'@mastra/code-sdk': patch
---

Fixed installing `@mastra/code-sdk` with npm. Its `@mastra/core` peer range (`>=1.87.1`) matched no published version, because 1.87.1 was never released and npm does not match prerelease versions such as `1.88.0-alpha.x` against that range. npm installs failed with `ETARGET No matching version found for @mastra/core@>=1.87.1 <2.0.0-0`. The range is now `>=1.88.0-0 <2.0.0-0`, the first core line that includes the fields the SDK needs.
