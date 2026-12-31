# Configure the environment and storage

Use `.env` in the template directory for local development. For a hosted run, set the application variables and attach a database in the target environment. [Deploy to Mastra Platform](deploy-to-mastra-platform.md)

## Node.js requirements

Use Node.js 22.22.0 or later on the 22 release line, or 24.11.0 or later on the 24 release line. If you use nvm, run `nvm install` and `nvm use` in the template directory to use Node.js 24.

## Application settings

| Variable                    | Value                                                                                                                             |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `OPENAI_API_KEY`            | OpenAI key for `ai-deployment` and `ai-content-publishing`.                                                                       |
| `RESEND_API_KEY`            | Resend key with permission to send from the configured sender.                                                                    |
| `RESEND_FROM`               | Sender address. You can include a display name such as `Approvals <approvals@example.com>`.                                       |
| `DEMO_APPROVER_EMAIL`       | Inbox for the two AI workflows. For `simulated-publication`, provide `reviewerEmail` in the workflow input.                       |
| `APPROVAL_BASE_URL`         | Public HTTPS origin, for example `https://approvals.example.com`. Use the origin alone, without a path, query, or fragment.       |
| `APPROVAL_SIGNING_SECRET`   | Unpadded base64url encoding of at least 32 bytes. Keep the value private and share it across instances that serve the same links. |
| `APPROVAL_MODE`             | Defaults to `confirmation` for the AI workflows. Use `one-click-demo` for automatic submission in a simulation.                   |
| `APPROVAL_LIFETIME_MINUTES` | Defaults to `60` for the AI workflows. Set a positive whole number of minutes from when the request is staged.                    |
| `RESEND_DEBUG`              | Keep wire diagnostics off. The template rejects `true` because this output can capture signed links.                              |

The standalone `simulated-publication` workflow always uses automatic submission and a one-hour deadline.

## Local tunnel settings

- Set `PORT` in `.env` if you change the local server port. Both `npm run dev` and `npm run tunnel:approvals` default to `4111`.
- If the address in `APPROVAL_BASE_URL` belongs to a different ngrok account, set `NGROK_CONFIG_FILE` to the absolute path of that account's private ngrok config.
- Use `npm run tunnel:approvals` for the supplied traffic policy and disabled local inspection. The policy forwards approval GETs and approval POSTs with the review page's submission media type.

## Choose a database

| `DATABASE_PROVIDER` | Local configuration                                                                                                                                    | On Mastra Platform                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| `local`             | Uses `mastra.db` in the project directory for a fresh checkout. To choose a different file, set `MASTRA_STORAGE_URL=file:/absolute/path/to/mastra.db`. | Choose a hosted provider.              |
| `turso`             | Set `TURSO_DATABASE_URL` to your `libsql://` database URL and `TURSO_AUTH_TOKEN` to its token.                                                         | Attach Turso to set both variables.    |
| `neon`              | Set `DATABASE_URL` to your Neon PostgreSQL connection string, including its connection options.                                                        | Attach Neon to set `DATABASE_URL`.     |
| `postgres`          | Create the database and set `DATABASE_URL` to a PostgreSQL URI such as `postgresql://user:password@localhost:5432/approvals`.                          | Attach Postgres to set `DATABASE_URL`. |

The template uses the selected provider for both Mastra workflow snapshots and approval records. If you leave `DATABASE_PROVIDER` unset, the template detects a configured Turso or PostgreSQL database. Choose explicitly when both are configured. A local run with neither configured uses file-backed LibSQL. Hosted runs need Turso, Neon, or Postgres. [Mastra Platform databases](https://mastra.ai/docs/mastra-platform/database)

### Keep existing data

Development and built servers share `mastra.db` at the project root, outside the generated `.mastra/` directory. If you are upgrading from a version that used `.mastra/mastra.db`, stop the old server first. The npm launcher copies that database to the project root before Mastra starts, provided no root database or explicit storage URL is configured.

If an older run left `mastra.db` under `src/mastra/public`, stop the server, move the database and any SQLite sidecar files out of `public`, and set `MASTRA_STORAGE_URL` to the new absolute `file:` URL.

If you change database targets, migrate the workflow snapshots and approval records together. Keep the same public origin and signing secret for outstanding links. [Recover after a restart](troubleshoot-approvals.md#recover-after-a-restart)
