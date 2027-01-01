The storage compatibility table is `docs/src/content/en/reference/storage/compatibility.mdx`

- Mark a storage Yes only when the shared tests of that column run and pass for it. They skip what a store reports as unsupported, so check that they ran. `createTestSuite` in `_test-utils/src/factory.ts` names the column of each suite and the ones to call separately. A new storage starts by calling it
- A new feature must work on every storage marked Yes in its column. If an important part is missing in one, opt it out of those tests, change it to Partial and add a note. An opt-out for a rare case keeps Yes. Yes means that users can use the feature, not that every method exists
- A feature without its own column belongs to the closest one
- When you fix a bug in one storage, check the others that have the feature
