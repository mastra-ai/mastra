The pubsub compatibility table is under "Choosing a backend" in `docs/src/content/en/docs/server/pubsub.mdx`

- A new feature must work on every pubsub marked Yes in its column, with the same test cases running for each. If you leave one out and an important part is missing there, change it to Partial and add a note. Yes means that users can use the feature, not that every method exists
- Unsupported means that the feature doesn't fit the backend by design, so don't add it there
- A feature without its own column belongs to the closest one
- When you fix a bug in one pubsub, check the others that have the feature
