The pubsub compatibility table is under "Choosing a backend" in `docs/src/content/en/docs/server/pubsub.mdx`

- Mark a pubsub Yes only when the shared tests of that column run and pass for it, not skipped. `createStreamsTestSuite` in `_test-utils/src/index.ts` names the column of each group. A new pubsub starts by calling it
- A new feature must work on every pubsub marked Yes in its column. If an important part is missing in one, opt it out of those tests, change it to Partial and add a note. An opt-out for a rare case keeps Yes. Yes means that users can use the feature, not that every method exists
- Unsupported means that the feature doesn't fit the backend by design, so don't add it there
- A feature without its own column belongs to the closest one
- When you fix a bug in one pubsub, check the others that have the feature
