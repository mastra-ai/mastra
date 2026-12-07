---
'@mastra/factory': minor
'@mastra/playground-ui': patch
---

Removed the retired `joinClosedIssue` field from intake rules. The intake rules API no longer returns it and refuses it on create and update (`422 invalid_intake_route`). Rules that joined a pull request to the card of the issue it closes are switched off once and lose the join, so they read as the plain pull request rule they otherwise are; pull requests already link to that card on their own. Each one an admin had changed and still had switched on is named in the project's intake decision log.

Drop the field from intake rule requests. To move the issue's card when its pull request opens, add a card-move rule on `pull_request.opened` instead:

```diff
 POST /web/factory/projects/:id/intake-routes
 {
   "name": "Pull requests take their issue to Review",
-  "target": { "boardKey": "work", "phaseKey": null, "joinClosedIssue": true }
+  "target": { "boardKey": "work", "phaseKey": "pr-review" },
+  "on": ["pull_request.opened"],
+  "pullRequestOpenedMovesOnly": true
 }
```
