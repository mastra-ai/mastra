Tier 1 storages: Postgres, LibSQL, MongoDB, MySQL, SQL Server, Cloudflare D1, Cloudflare Durable Objects. The other tiers are in `docs/src/content/en/reference/storage/support-tiers.mdx`

- Add a new memory or workflows capability to every tier 1 storage, with its shared tests from `stores/_test-utils` turned on in each
- `createTestSuite` skips the tests of a capability that a storage reports as unsupported, and some suites, such as `createSignalAdmissionTest`, must be called separately. Check that the new tests run
- When you fix a bug in one storage, check the others for it, tier 2 included
