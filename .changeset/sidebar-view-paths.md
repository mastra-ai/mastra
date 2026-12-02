---
'@mastra/playground-ui': minor
---

`Sidebar.NavStack.View` takes `paths`, URLs that open it along with everything under them, and `exactPaths`, URLs that open it on their own. Links elsewhere in the stack that lead into a view now show the caret by themselves, and a link inside the view it points to shows none. `opensView` on a link still sets the caret explicitly, `true` or `false`.
