---
'@mastra/core': patch
---

Fixed types degrading to `any` under `moduleResolution: "NodeNext"`. Published declarations imported folders such as `'..'` and used extensionless inline types such as `import("../tools")`, which NodeNext cannot resolve, so types like `Session` from `@mastra/core/auth` and the `Mastra` instance in background tasks silently became `any`. Declarations now point at the exact `.js` file, so NodeNext projects get the same type errors as bundler projects.
