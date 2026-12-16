---
'@mastra/server': patch
---

Fixed server route types degrading to `any` under `moduleResolution: "NodeNext"`. Route declarations referenced the route context through extensionless inline types such as `import(".")`, which NodeNext cannot resolve. They now point at the exact `.js` file, so handler parameters keep their types.
