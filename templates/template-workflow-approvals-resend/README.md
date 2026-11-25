# Email Approvals with Resend

Pause a Mastra workflow to ask for approval by email. Resend delivers the proposal with signed **Approve** and **Decline** links. After the reviewer confirms their choice in the browser, Mastra resumes the original run with the recorded decision.

## Why we built this

Reviewers often work outside the app that started the workflow. Email brings the proposal to their inbox, and the workflow can wait while they review it. The template records the decision before resuming the stored run, so a server restart or a repeated click can still refer to the original request.

## Prerequisites

- **OpenAI API key** for `OPENAI_API_KEY`. The two AI workflows generate proposals with `openai/gpt-4.1-mini`. [Create an OpenAI API key](https://platform.openai.com/api-keys)
- **Resend sending key and inbox** for `RESEND_API_KEY`, `RESEND_FROM`, and `DEMO_APPROVER_EMAIL`. For a first run, use `onboarding@resend.dev` as the sender and the email address on your Resend account as the reviewer. To send to other reviewers, use a verified sending domain and turn off click tracking so action links go directly to your app. [Create a Resend API key](https://resend.com/api-keys) · [Test sender restrictions](https://resend.com/docs/knowledge-base/403-error-resend-dev-domain) · [Click tracking](https://resend.com/blog/open-and-click-tracking)
- **ngrok account and CLI** with your account token configured. Use the HTTPS address assigned to your account for `APPROVAL_BASE_URL`. Turn off Full Capture in ngrok so signed links and their contents stay out of the traffic inspector. [Set up ngrok](https://ngrok.com/docs/start) · [Traffic Inspector settings](https://ngrok.com/docs/obs/traffic-inspection/http-requests)
- **Signing secret** for `APPROVAL_SIGNING_SECRET`. Generate it during setup and keep the same value across restarts.

## Quickstart 🚀

1. **Open the template**
   - From a checkout that contains this template, run `cd templates/template-workflow-approvals-resend` from the repository root, then `npm install`.
   - Once the template is published in the Mastra catalog, run `npx create-mastra@latest workflow-approvals-resend --template workflow-approvals-resend` to scaffold it and install dependencies. Then run `cd workflow-approvals-resend`.
2. **Configure approvals**
   - Run `cp .env.example .env` and fill in the values from [Prerequisites](#prerequisites).
   - Run `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` and save the output as `APPROVAL_SIGNING_SECRET`.
3. **Start Mastra and ngrok**
   - Run `npm run dev`. In a second terminal in the same directory, run `npm run tunnel:approvals`. The tunnel makes the review page reachable over HTTPS while you use Studio locally.
4. **Approve a deployment plan**
   - Open [Mastra Studio](http://127.0.0.1:4111), go to **Workflows**, select `ai-deployment`, and run it with `{"request":"Plan a rollout for a fictional inventory dashboard"}`.
   - The workflow drafts a plan and pauses for review. Choose **Approve** in the email, then **Confirm approval** in the browser.
   - Return to the original run in Studio and check that it completes with `protectedEffect: true` for the simulated deployment.

## Try it out

- **Decline a publication draft.** Run `ai-content-publishing` with `{"request":"Draft a launch announcement for a weekly inventory report"}`. Choose **Decline** in the email, then **Confirm decline** in the browser. The original run finishes with `protectedEffect: false`.
- **Try automatic submission.** Run `simulated-publication` with `{"reviewerEmail":"you@example.com","draftId":"demo-draft","revision":1}`, using an inbox your sender can reach. This workflow skips OpenAI and submits the selected decision as soon as the review page loads. Keep automatic submission for simulated work because some email scanners run page scripts.
- **Restart with an approval pending.** Start a run, wait for its email, then restart Mastra with the same database, origin, and signing secret. Open the original link before it expires and check that the same run resumes. [Troubleshoot approvals](docs/troubleshoot-approvals.md#recover-after-a-restart)

## Customization

- Ask a coding agent to explore the approval workflow and propose a plan. For example, “Adapt this workflow to email a reviewer before scheduling a simulated data export.”
- Change the email layout in [email.ts](src/mastra/approvals/email.ts) or use `createApprovalStep` in your own workflow. [Add email approval to a workflow](docs/add-email-approval.md)

## Guides

- [Configure the environment and storage](docs/configure-environment-and-storage.md)
- [Deploy to Mastra Platform](docs/deploy-to-mastra-platform.md)
- [Troubleshoot approvals](docs/troubleshoot-approvals.md)

## About Mastra templates

This template is under development in the [Mastra fork](https://github.com/drantunes/mastra). It shows how to add email review to a suspended workflow. [Contribute to this template](CONTRIBUTING.md)
