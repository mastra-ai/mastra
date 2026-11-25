# Run approvals locally

Copy `.env.example` to `.env` after running `npm install`. File-backed LibSQL is ready with `DATABASE_PROVIDER=local`. Use the [database setup](configuration.md#run-with-each-database) to connect to Turso, Neon, or Postgres from your machine.

## Configure email and ngrok

1. Set `RESEND_API_KEY`, `RESEND_FROM`, and `DEMO_APPROVER_EMAIL`. For a local inbox check, use `onboarding@resend.dev` and the email address on your Resend account. For other recipients, verify a sending domain and use an address on that domain. Disable click tracking on your domain to test direct approval links. [Resend sender restrictions](https://resend.com/docs/knowledge-base/403-error-resend-dev-domain) · [Click tracking settings](https://resend.com/blog/open-and-click-tracking)
2. For the AI examples, set `OPENAI_API_KEY`. Generate a signing secret and save the output as `APPROVAL_SIGNING_SECRET`.

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
   ```

3. Install ngrok, configure your account token, and set `APPROVAL_BASE_URL` to your assigned HTTPS origin. Disable account-level Full Capture. The packaged tunnel disables local inspection and forwards only approval GET requests and POSTs with the review page’s submission media type. If the domain belongs to another ngrok account, set `NGROK_CONFIG_FILE` to that account's private configuration file. [ngrok setup](https://ngrok.com/docs/start)
4. Run `npm run dev` and `npm run tunnel:approvals` in separate terminals. Open Studio at `http://127.0.0.1:4111`. If you change the port, set `PORT` in `.env` so both commands use the same value.

## Run the examples

| Workflow                | Studio input                                                              | What the example does                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `ai-deployment`         | `{"request":"Plan a rollout for a fictional inventory dashboard"}`        | Drafts a rollout plan and asks for review before recording a simulated deployment.                                                         |
| `ai-content-publishing` | `{"request":"Draft a launch announcement for a weekly inventory report"}` | Drafts an announcement and asks for review before recording a simulated publication.                                                       |
| `simulated-publication` | `{"reviewerEmail":"you@example.com","draftId":"demo-draft","revision":1}` | Builds a proposal from the supplied draft and revision, without calling OpenAI. Opening an action link automatically submits the decision. |

For the two AI examples, the workflow takes the reviewer, review mode, and deadline from your environment. The default `confirmation` mode asks the reviewer to confirm the action selected in the email. `one-click-demo` submits it automatically and is intended for the simulated examples. Email scanners that execute page scripts can trigger automatic submission.

Each workflow suspends before sending the email. After the browser records the decision, check the original run in Studio. **Approve** records one simulated effect and **Decline** finishes with `protectedEffect: false`. If the process stops after sending the email, restart it with the same database, origin, and signing secret to continue the same run. [Operations and recovery](operations.md)
