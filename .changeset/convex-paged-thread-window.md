---
'@mastra/convex': patch
---

Reading messages one page at a time no longer loads the whole thread or resource for every page. When a caller pages a single thread, or all of a resource's messages, by `createdAt` and passes `includeTotal: false` (Observational Memory does this when it first reads a long history), Convex now reads only the rows up to the requested page. In a 1,000-message thread or resource, the first three 50-row pages read 51, 101 and 151 documents instead of 1,000 each.

Resource reads use a new `by_resource_created` index on the messages table. Convex builds it when you deploy the schema. Messages with the same `createdAt` in a resource read now come in creation order, oldest first for `ASC` and newest first for `DESC`, in both the paged and the full read.

If your deployed Convex functions are older than this package, reads fall back to the previous full read. Run `npx convex deploy`, then restart the Mastra process or recreate the storage instance. The instance remembers an unsupported window read, so deploying the functions alone does not enable faster reads in an already-running instance.
