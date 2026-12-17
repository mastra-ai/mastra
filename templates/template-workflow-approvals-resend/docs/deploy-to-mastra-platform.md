# Deploy to Mastra Platform

## Start from the GitHub README

1. Click **Deploy to Mastra Platform** in the README of the public standalone template repository. A private source shows “There’s no public GitHub repository at this link,” even when you can read it on GitHub. Check the GitHub owner and repository in the form. Leave **Clone to my GitHub** off to deploy directly from the source.
2. Choose the project name and region. For a first Turso deployment, fill in only `DATABASE_PROVIDER=turso` under **Environment variables**. You will enter the remaining application settings together in step 5. Choose **Create project**. This starts the first build and creates the **production** environment. The form for this template has no database picker or assigned Server URL.
3. In the project **Overview**, select **Add a database** (or **Databases → Add database**). Select **Turso**, choose **production**, then **Attach database**. Wait for **Ready**. Mastra supplies `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` for that environment. If a build started before the database was available and fails with missing Turso variables, redeploy the same source after provisioning. [Database setup for other providers](configure-environment-and-storage.md#choose-a-database)
4. When the deployment is **Ready**, return to **Overview**. Copy the HTTPS origin labeled **Server** for `APPROVAL_BASE_URL`, for example `https://my-project.server.mastra.cloud`. The adjacent **Studio** link opens the operator interface. Omit `/api`, paths and query strings from the origin. You can get both addresses before sending any email.

   Check the Server access banner on **Overview** before enabling live credentials. With the default open Server, anyone with the URL can invoke workflows that use your OpenAI or Resend key. For a shared production deployment, authenticate workflow administration and execution. Allow reviewers to reach the approval routes, and exclude their query strings and request bodies from access logs. If reviewers need to sign in, [require a signed-in reviewer](add-email-approval.md#require-a-signed-in-reviewer).

5. In **Environments → production → Settings → Manage environment variables for production**, choose **Add or import**. The **Raw** tab accepts one `KEY=value` per line. Apply the values to **production**. If you already have a working private `.env`, reuse its application credentials. For a first setup, use the values below. Enter the two deployment-specific values for this environment.

   | Keys                                                                     | Production values                                                                                                                                                                                                                                    |
   | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `OPENAI_API_KEY`, `RESEND_API_KEY`, `RESEND_FROM`, `DEMO_APPROVER_EMAIL` | Use your OpenAI key, Resend sending key, sender and reviewer inbox. With `onboarding@resend.dev`, send to your Resend account email. For other recipients, use a verified sending domain with click tracking disabled.                               |
   | `APPROVAL_SIGNING_SECRET`, `APPROVAL_MODE`, `APPROVAL_LIFETIME_MINUTES`  | For a new signing secret, run `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` locally and save the output privately. Reuse it across deploys. Set the mode to `confirmation` and the lifetime to `60` minutes. |
   | `DATABASE_PROVIDER`, `APPROVAL_BASE_URL`                                 | Use `turso` and the **Server** origin from step 4. Local database and ngrok settings belong in the local environment.                                                                                                                                |

6. Choose **Review variables → Add variables**, then **Save**. The dashboard says that saved changes are not live yet. Select **Restart saved changes** and wait for **Environments restarted successfully** before starting a workflow. Verify that the Server responds at `/health`. This checks reachability. The email test below also exercises OpenAI, Resend and storage.

## Verify an email decision

1. In **Studio → Workflows → ai-deployment**, enter “Plan a rollout for a fictional inventory dashboard” in the **Request** field and select **Run**. If you use the **JSON** input view, enter `{"request":"Plan a rollout for a fictional inventory dashboard"}`. Keep the run ID.
2. When the run suspends, open its email and choose **Approve**, then **Confirm approval** in the browser. The result page confirms that resumption was queued. Refresh the workflow in Studio, select the original run under **Recent runs**, and open **Run data → Output**. Look for `decision: "approved"` and `protectedEffect: true`.
3. Start a fresh **ai-content-publishing** run with the request “Draft a launch announcement for a weekly inventory report.” Choose **Decline** in its email, then **Confirm decline**. Check the original run for `decision: "declined"` and `protectedEffect: false`. Studio reports **Success** for both paths because each workflow handled the reviewer’s decision.

## Subsequent deploys

To deploy from the CLI, run `npx mastra deploy --project <project-slug> --env <environment-slug>` from a template checkout without a local `.env` file so the CLI uses the hosted settings. [Mastra deployment and environment variables](https://mastra.ai/docs/mastra-platform/deploy/overview#environment-variables)

The server creates the workflow and approval tables when it initializes storage. The database role needs permission to create tables and read and write their contents. Mastra's managed Postgres runs in a VPC, so run database-dependent operator commands from an environment that can reach it. [Hosted PostgreSQL access](https://mastra.ai/docs/mastra-platform/database#neon-and-postgres)

If you run your own ingress, allow `application/vnd.mastra.approval+json` for approval POSTs and set a request body deadline there. This content type lets the approval route read the body with its own five-second deadline.

For redeploys, keep the same database, public origin, and signing secret to preserve existing links and pending work. [Recover after a restart](troubleshoot-approvals.md#recover-after-a-restart)
