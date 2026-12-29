---
'@mastra/factory': patch
---

Fixed pull requests, comments and reviews that Factory writes to GitHub showing an internal id, such as `> Opened by @factory-project:<id>` or `> Opened by @user_<id>`. The `> Opened by` line now appears only when the person's GitHub login is known, for example `> Opened by @alice`. Otherwise the text is posted without it.
