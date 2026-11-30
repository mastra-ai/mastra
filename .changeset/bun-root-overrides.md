---
'@mastra/deployer': patch
---

Fixed `mastra build` dropping the project's Bun `overrides` (or `resolutions`, when no `overrides` are set) from the install in `.mastra/output`. The output install now honors the project's override versions. A parent-scoped override (`parent>name` or `parent/name`) is copied too, unless it targets a workspace package packed into the output, since the packed tarball must win. Object-form nested overrides and version-qualified selectors (`name@range`) are not copied yet.
