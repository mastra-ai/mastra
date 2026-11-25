# Workflow Approvals with Resend

When a Mastra workflow suspends for human review, how does the reviewer send their decision back? This template uses Resend to email the proposal with signed **Approve** and **Decline** links. The reviewer opens a link and confirms their choice in the browser. Mastra then resumes the original run and follows the selected path.

## Why we built this

Reviewers often work outside the app that started the workflow. Email brings the proposal and decision links to their inbox, where they can review it on their own time. The template shows how to keep that handoff reliable across restarts and repeated clicks by storing the suspended run and recording the decision before queuing the resume.

## Prerequisites

- [**OpenAI API key**](https://platform.openai.com/api-keys) for `OPENAI_API_KEY`.
- [**Resend API key and sender**](https://resend.com/api-keys) for `RESEND_API_KEY` and `RESEND_FROM`.
- [**ngrok HTTPS address**](https://ngrok.com/docs/start) for `APPROVAL_BASE_URL` when testing locally.

## Quickstart 🚀

1. **Install the template**
   - From this template directory, run `npm install`.
2. **Create your environment file**
   - Copy `.env.example` to `.env` and fill in the values from Prerequisites. Follow the local walkthrough below to send your first approval.

## Try it out

1. **Set up local email approvals**
   - Set `DEMO_APPROVER_EMAIL` to your test inbox. For a first run, use `RESEND_FROM=onboarding@resend.dev` and your Resend account email. To reach other reviewers or test direct buttons, use a verified sending domain with click tracking disabled. [Local email setup](docs/local.md#configure-email-and-ngrok)
   - Generate `APPROVAL_SIGNING_SECRET` with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`. Save it in `.env` and keep it across restarts.
   - Configure your ngrok account, set `APPROVAL_BASE_URL` to its HTTPS origin, and keep `DATABASE_PROVIDER=local` for a persistent database on your machine. [Local tunnel setup](docs/local.md#configure-email-and-ngrok)
2. **Start Mastra and ngrok**
   - Run `npm run dev`. In another terminal, run `npm run tunnel:approvals`. Open [Mastra Studio](http://127.0.0.1:4111).
3. **Approve a deployment plan**
   - In Studio, run `ai-deployment` with `{"request":"Prepare a rollout plan for a fictional inventory dashboard"}`. The workflow drafts a plan and suspends. Open **Approve** in the email, confirm, then check that the original run completes with `protectedEffect: true`. The effect is a simulated deployment recorded in the database.
4. **Decline a publication draft**
   - Run `ai-content-publishing` with `{"request":"Draft a launch announcement for a weekly inventory report"}`. Confirm **Decline** from the email and check that the run reports `protectedEffect: false`.
5. **Try the one-click demo**
   - Run `simulated-publication` with `{"reviewerEmail":"you@example.com","draftId":"demo-draft","revision":1}`. Use an inbox your sender can reach. The browser submits the selected decision automatically when the link opens. [Review modes and expected results](docs/local.md#run-the-examples)

## Customization

- Ask a coding agent to trace the proposal, approval, and outcome steps in `src/mastra/workflows/use-cases.ts` and propose a plan. For example, “Adapt this workflow to email a reviewer before scheduling a simulated data export.”
- Change what reviewers see in `src/mastra/approvals/email.ts`, or reuse `createApprovalStep` in your own workflow. [Code walkthrough](docs/customization.md)

## Documentation

- [Local setup and example workflows](docs/local.md)
- [Environment variables and database setup](docs/configuration.md)
- [Operations and recovery](docs/operations.md)
- [Verified reviewer sessions](docs/verified-reviewers.md)

## Deploy to Mastra Platform

1. Attach Turso, Neon, or Postgres to the target environment.
2. Set the application variables and choose the attached `DATABASE_PROVIDER`. Use the deployed HTTPS origin for `APPROVAL_BASE_URL`.
3. Deploy, check `/health`, and verify that an email decision resumes the original run. [Hosted setup](docs/hosted.md)

## About Mastra templates

This template is being developed in the [Mastra fork](https://github.com/drantunes/mastra) to show how to add email review to a suspended workflow. [Contributing](CONTRIBUTING.md)
