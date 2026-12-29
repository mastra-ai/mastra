The storage compatibility table is `docs/src/content/en/reference/storage/compatibility.mdx`

- A new feature must work on every storage marked Yes in its column, with the shared tests running for each. If you leave one out, change it to Partial and add a note on what is missing
- A feature without its own column belongs to the closest one
- When you fix a bug in one storage, check the others that have the feature
- `createTestSuite` skips a capability the store reports as unsupported, and some suites must be called separately. Check that the tests of a new capability ran
