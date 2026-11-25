# Deploy to Mastra Platform

1. Create or choose a project and environment in [Mastra Platform](https://projects.mastra.ai/). Attach Turso, Neon, or Postgres and wait for the database to be ready. The platform supplies the connection variables. [Attach a database](https://mastra.ai/docs/mastra-platform/database#attach-from-project-settings)
2. In that environment, set `DATABASE_PROVIDER` to `turso`, `neon`, or `postgres` to match the database. Set the OpenAI, Resend, reviewer, and signing variables. Use the deployed server's public HTTPS origin for `APPROVAL_BASE_URL` and a verified Resend sending domain with click tracking disabled. [Application settings](configure-environment-and-storage.md#application-settings)
3. From the template directory, run `npx mastra deploy --project <project-slug> --env <environment-slug>` with the project and environment you configured. Use a copy without a local `.env` file so the CLI uses the settings you saved on the platform. [Mastra deployment and environment variables](https://mastra.ai/docs/mastra-platform/deploy/overview#environment-variables)
4. Check `/health` on the server. Start `ai-deployment` from Studio, approve the plan by email, and check that the original run completes with `protectedEffect: true`. [Example input](../README.md#quickstart-)

Keep Studio and workflow administration behind your platform access controls. Allow reviewers to reach the approval routes, and exclude their query strings and request bodies from access logs. If reviewers need to sign in, [require a signed-in reviewer](add-email-approval.md#require-a-signed-in-reviewer).

The server creates the workflow and approval tables when it initializes storage. The database role needs permission to create tables and read and write their contents. Mastra's managed Postgres runs in a VPC, so run database-dependent operator commands from an environment that can reach it. [Hosted PostgreSQL access](https://mastra.ai/docs/mastra-platform/database#neon-and-postgres)

If you run your own ingress, allow `application/vnd.mastra.approval+json` for approval POSTs and set a request body deadline there. This content type lets the approval route read the body with its own five-second deadline.

For redeploys, keep the same database, public origin, and signing secret to preserve existing links and pending work. [Recover after a restart](troubleshoot-approvals.md#recover-after-a-restart)
