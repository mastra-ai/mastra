# Run approvals on Mastra Platform

1. Attach a persistent Turso, Neon, or Postgres database to the target environment. Select that provider with `DATABASE_PROVIDER`. The platform supplies the connection settings. [Hosted databases](https://mastra.ai/docs/mastra-platform/database)
2. Set the OpenAI, Resend, reviewer, and signing variables in the deployment environment. Set `APPROVAL_BASE_URL` to the final public HTTPS origin that serves the approval routes. Keep the origin and signing secret stable across deploys. [Environment variables](configuration.md#application-settings)
3. Deploy the template and check `/health`. Start `ai-deployment` in Studio, approve the emailed plan, and check the original run for `protectedEffect: true`. [Mastra deployment](https://mastra.ai/docs/mastra-platform/deploy/overview)

Use a verified Resend sending domain for other reviewers. Turn off click tracking on that domain for direct approval links. Keep Studio and workflow administration behind your platform access controls and keep approval URL query strings out of request logs. If reviewers need to sign in, use the [verified reviewer guide](verified-reviewers.md).

The server initializes the workflow and approval tables on the attached database. The runtime role needs permission to create the tables and read and write their contents. With Postgres VPC, initialization runs from the deployed service inside the VPC.

If you configure your own ingress, accept only `application/vnd.mastra.approval+json` for approval POSTs and set a request body deadline at the edge. This media type leaves body parsing to the approval route, which applies its five-second read deadline.

For recovery, redeploy against the same database, public origin, and signing secret. Inspect the original run and correlate the `Approval lifecycle` events by approval ID. Run the expiry command only from a trusted operator environment that can reach the deployed database, including VPC access where required. [Operations and recovery](operations.md)
