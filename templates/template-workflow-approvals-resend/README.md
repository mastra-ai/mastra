# Workflow Approvals with Resend

Pause a Mastra workflow for human review. Resend delivers an email with signed approval and decline links, and the workflow resumes after recording the reviewer's decision. The included use cases prepare a simulated deployment plan or publication draft and record the outcome.

## Why we built this

An approval can arrive after a server restart or be submitted twice. This template demonstrates how to keep the suspended run, notification, decision, and resume work durable so a reviewer can return to the same request and only one decision takes effect.

## Prerequisites

- **[OpenAI API key](https://platform.openai.com/api-keys)**: set `OPENAI_API_KEY` for the proposal writer used by the AI workflows.
- **[Resend API key](https://resend.com/api-keys)**: set `RESEND_API_KEY` and `RESEND_FROM` for email delivery. The shared testing sender `onboarding@resend.dev` sends only to your Resend account email and supports synthetic inbox checks. Approval buttons from this sender were observed using Resend click-tracking redirects. For a live smoke test with direct approval buttons, use a [verified sending domain](https://resend.com/domains) with click tracking disabled in its domain settings. A tracked-link test does not verify that condition. See the [operations guide](guides/operations.md#validate-local-wiring-and-live-delivery).
- Set `DEMO_APPROVER_EMAIL` to the reviewer for the two AI workflows. The defaults are `APPROVAL_MODE=confirmation` and `APPROVAL_LIFETIME_MINUTES=60`. Generate a stable `APPROVAL_SIGNING_SECRET` with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`.
- **[ngrok access](https://ngrok.com/docs/start)**: set `APPROVAL_BASE_URL` to the public HTTPS origin that serves the review links. For local development, configure ngrok with your authtoken and use your assigned HTTPS origin. If that domain belongs to a separate account, set optional `NGROK_CONFIG_FILE` to that account's private configuration file. [ngrok setup](https://ngrok.com/docs/start)

## Quickstart 🚀

1. **Open the template**
   - From this template directory, run `npm install`. Once the template is listed in the Mastra catalog, you can also scaffold it with `npx create-mastra@latest workflow-approvals --template workflow-approvals-resend` and enter the `workflow-approvals` directory.
2. **Configure the environment**
   - Copy `.env.example` to `.env` and fill in the values from Prerequisites. Keep `DATABASE_PROVIDER=local` for file-backed storage.
3. **Start the dev server and tunnel**
   - Run `npm run dev` and, in another terminal, run `npm run tunnel:approvals`. Open Studio at `http://127.0.0.1:4111`. If Studio starts on a different port, set `PORT` to match in both processes.
4. **Request an approval**
   - Run the `ai-deployment` workflow with `{"request":"Prepare a rollout plan for a fictional inventory dashboard"}`. The run suspends while Resend delivers the plan. Open **Approve** and confirm the decision. Studio shows the resumed run and its recorded simulated outcome.

## Try it out

- Run `ai-content-publishing` with `{"request":"Draft a launch announcement for a weekly inventory report"}`. Decline the draft from the email and check that the completed run reports `protectedEffect: false`.
- To exercise expiry recovery, use `APPROVAL_LIFETIME_MINUTES=1` for a new request, wait for expiry, and run `npm run approval:resolve -- <approval-id> approve` or `npm run approval:resolve -- <approval-id> cancel`. Find the ID in the suspended step. The first resumes that original run; the second records native cancellation with no effect. See the [operations guide](guides/operations.md).
- Run `simulated-publication` with `{"reviewerEmail":"you@example.com","draftId":"demo-draft","revision":1}`. Use an address your sender can reach. Its one-click demo records the selected decision when the link opens.
- Stop the server after receiving an approval email. Restart with the same database, origin, and signing secret, then confirm the decision. The original suspended run resumes.

## Customization

- Ask a coding agent to inspect the workflow and approval policy before changing them. For example, “Plan a workflow that emails a reviewer before scheduling a simulated data export.”
- Change the proposal, approval step, and simulated outcome in `src/mastra/workflows/use-cases.ts` to model another review process.

## Local operation and recovery

Use `APPROVAL_MODE=confirmation` for an explicit selected-action button. `one-click-demo` must be chosen explicitly and is limited to the simulated profiles. JavaScript opening the link submits the decision in demo mode. A GET-only scan records no decision. By default, anyone holding a valid signed link can act on it. To require a matching reviewer session, see the [verified reviewer guide](guides/verified-reviewers.md).

Recovery starts with the normal `npm run dev` entry point. Preserve the same database and signing configuration across restart. Structured `Approval lifecycle` events correlate requests, provider acceptance, decisions, expiry and dispatch results by approval ID without including links, addresses or proposal content. Provider acceptance, a recorded decision, and the workflow's final result are independent observations.

The [operations guide](guides/operations.md) explains the plain-text expiry command, queued dispatch recovery, attention categories, database backups and a live smoke checklist. Run `npm run test:approval-operations` for deterministic operations proofs. Live inbox rendering and public ngrok access require separate observation with your configured services.

## Database configuration

| `DATABASE_PROVIDER` | Mastra adapter                          | Connection                                                                                                     |
| ------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `local`             | `LibSQLFactoryStorage`                  | Persistent `mastra.db` in the project directory for new installations. Optional `MASTRA_STORAGE_URL` override. |
| `turso`             | `LibSQLFactoryStorage`                  | `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`                                                                    |
| `neon`              | `PgFactoryStorage` with `PostgresStore` | `DATABASE_URL`                                                                                                 |
| `postgres`          | `PgFactoryStorage` with `PostgresStore` | `DATABASE_URL`, including Mastra Platform Postgres VPC                                                         |

An explicit provider takes precedence. When `DATABASE_PROVIDER` is omitted or blank, a complete Turso configuration or a valid PostgreSQL URL selects the backend automatically. If both are available, choose a provider explicitly. The local fallback is available outside Mastra Platform. An incomplete managed configuration reports the missing variables when there is no other usable backend.

The workflow engine persists suspended runs and recovery state. Four transactional application collections persist approval requests, notifications, resume dispatches, and simulated outcomes. Both SQL adapters also offer Memory and Knowledge storage. This template's proposal agent uses neither. Redis offers Memory and workflow storage, but lacks the transactional application collections and Knowledge domain. `redis` and `REDIS_URL` alone cannot back the template. [Mastra storage](https://mastra.ai/docs/storage) · [Redis adapter](https://mastra.ai/integrations/databases/redis)

### Existing databases

Keep the existing `MASTRA_STORAGE_URL` to reopen an existing file. Older launches with the default location also continue to use a database already present in their working directory. For example, older `mastra dev` launches placed it in `src/mastra/public`. Before building or deploying from that checkout, stop the server and move the database and any SQLite sidecar files out of `public`, which Mastra copies into the build. Set `MASTRA_STORAGE_URL` to the file's absolute `file:` URL so dev and built servers use the same file.

Changing database targets starts using the data at the new target. To carry existing approvals across targets, back up and migrate the approval collections and Mastra workflow state together before switching traffic. Preserve the signing secret and public origin for outstanding links.

## Mastra Platform deployment

1. Attach Turso, Neon, or Postgres to the target environment in project settings.
2. Supply the application settings from `.env.example` in the deployment form and set `DATABASE_PROVIDER` to the attached provider. Set `APPROVAL_BASE_URL` to the deployed HTTPS origin. Use environment-specific settings if deploying with the CLI so the local `DATABASE_PROVIDER=local` value stays local.
3. Deploy and check `/health`, then run a workflow and verify that a decision resumes it. The platform injects the connection credentials for the attached database. Neon and Postgres use the same adapter, which keeps the connection URL's options.

Mastra initializes its workflow schema from the running server. The approval worker initializes the application's collections during startup reconciliation when approval email is configured. The first approval operation also initializes them if needed. The runtime database role needs permission to create and update the template's tables. Approval policy is loaded from environment settings, so there is no seed command. With Postgres VPC this initialization runs inside the deployed service, which can reach the private database. [Hosted databases](https://mastra.ai/docs/mastra-platform/database) · [System environment variables](https://mastra.ai/docs/mastra-platform/system-environment-variables) · [Deploy to Mastra Platform](https://mastra.ai/docs/mastra-platform/deploy/overview)

## About Mastra templates

This template is being developed in the [Mastra fork](https://github.com/drantunes/mastra) to demonstrate durable email-based approvals with Resend.
