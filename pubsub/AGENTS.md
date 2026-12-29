The pubsub compatibility table is under "Choosing a backend" in `docs/src/content/en/docs/server/pubsub.mdx`

- A new feature must work on every pubsub marked Yes in its column, with the shared tests running for each. If you leave one out, change it to Partial and add a note on what is missing
- A feature without its own column belongs to the closest one
- When you fix a bug in one pubsub, check the others that have the feature
