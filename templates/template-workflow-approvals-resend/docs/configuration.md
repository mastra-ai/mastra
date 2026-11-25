# Environment and databases

Use `.env` in the template directory for local development. On Mastra Platform, set the application variables in the target deployment environment and attach a database. [Local setup](local.md) · [Hosted setup](hosted.md)

## Application settings

| Variable                    | Default                      | Purpose                                                                                                                                                   |
| --------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENAI_API_KEY`            | Required for the AI examples | Lets Mastra's proposal writer generate a plan or draft using OpenAI.                                                                                      |
| `RESEND_API_KEY`            | Required for email           | Resend key with permission to send from the configured domain.                                                                                            |
| `RESEND_FROM`               | Required for email           | Sender address, optionally with a display name such as `Approvals <approvals@example.com>`.                                                               |
| `DEMO_APPROVER_EMAIL`       | Required for the AI examples | Inbox for `ai-deployment` and `ai-content-publishing`. The `simulated-publication` workflow takes its reviewer in the run input.                          |
| `APPROVAL_BASE_URL`         | Required for email           | Public HTTPS origin for the review page and decision endpoint. Use an origin such as `https://approvals.example.com`, without a path, query, or fragment. |
| `APPROVAL_SIGNING_SECRET`   | Required for email           | Stable, unpadded base64url encoding of at least 32 bytes. Keep it private and consistent across instances that serve the same links.                      |
| `APPROVAL_MODE`             | `confirmation`               | `confirmation` or `one-click-demo` for the two AI examples. The standalone simulation defines its own one-click policy.                                   |
| `APPROVAL_LIFETIME_MINUTES` | `60`                         | Positive whole number of minutes from when each AI proposal is staged. The standalone simulation uses one hour.                                           |
| `RESEND_DEBUG`              | `false`                      | Keep wire diagnostics disabled. The template rejects `true` because debug output can include signed links.                                                |
| `PORT`                      | `4111` locally               | Mastra dev server and ngrok upstream port.                                                                                                                |
| `NGROK_CONFIG_FILE`         | ngrok's default config       | Optional absolute path to a private config for the account that owns the tunnel's HTTPS address.                                                          |

## Run with each database

Set one of these configurations and run `npm run dev` locally or deploy to Mastra Platform. Keep the rest of the application settings from the table above.

| `DATABASE_PROVIDER` | Set locally in `.env`                                                                                                                            | Mastra Platform                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `local`             | Keep the default `mastra.db` file. Set optional `MASTRA_STORAGE_URL=file:/absolute/path/to/mastra.db` to open a specific persistent LibSQL file. | Choose a hosted provider.                                          |
| `turso`             | Set `TURSO_DATABASE_URL` to your `libsql://` database URL and set `TURSO_AUTH_TOKEN` to its token.                                               | Attach Turso to inject both variables.                             |
| `neon`              | Set `DATABASE_URL` to your Neon PostgreSQL connection string, including its connection options.                                                  | Attach Neon to inject `DATABASE_URL`.                              |
| `postgres`          | Set `DATABASE_URL` to a PostgreSQL connection string such as `postgresql://user:password@localhost:5432/approvals`. Create the database first.   | Attach Postgres, including Postgres VPC, to inject `DATABASE_URL`. |

An explicit provider takes precedence. With `DATABASE_PROVIDER` blank or absent, the template detects a complete Turso configuration or a valid PostgreSQL URL. Choose a provider explicitly when both are configured. With no managed credentials, a local run falls back to file-backed LibSQL.

The same database holds Mastra's workflow snapshots and the template's transactional approval, notification, dispatch, and outcome records. LibSQL covers local files and Turso. The PostgreSQL adapter covers both Neon and Postgres. Redis lacks the transactional approval storage required here.

### Keep existing data

Use the same `MASTRA_STORAGE_URL` for an existing database. If an older development run left `mastra.db` in `src/mastra/public`, stop the server and move the file with its SQLite sidecars outside `public` before building. Set `MASTRA_STORAGE_URL` to its new absolute `file:` URL so both development and built servers open the same database.

When changing database targets, migrate the workflow snapshots and approval records together before switching traffic. Preserve the signing secret and public origin for outstanding links. [Recovery](operations.md#recover-after-interruption)

## Mastra-managed variables

Mastra's local launcher sets `MASTRA_PROJECT_ROOT` for project-relative paths and `MASTRA_DEV` for development startup. Mastra Platform sets `MASTRA_ENVIRONMENT_ID`, `MASTRA_ENVIRONMENT_NAME`, and `MASTRA_PLATFORM_REGION`; the template uses these to detect the hosted runtime. [Mastra Platform environment variables](https://mastra.ai/docs/mastra-platform/system-environment-variables)
