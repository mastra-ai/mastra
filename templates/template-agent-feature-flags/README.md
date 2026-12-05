# Agent Feature Flags

Roll out agent versions, models, tools, and workflows with PostHog feature flags in Mastra. The included support demo takes a message and runs it through the configuration assigned to the selected user. It returns troubleshooting guidance and shows which release handled the request.

## Why we built this

Agent changes often reach users together. Separate flags let you test a new model, enable a tool for a subset of users, or roll back an agent version without redeploying. Each run gets a consistent assignment. A separate kill switch can block beta behavior on new runs and stop a running workflow before its next protected action.

## Prerequisites

- **[OpenAI API key](https://platform.openai.com/api-keys)**. Set `OPENAI_API_KEY` for the demo's `openai/gpt-5-nano` and `openai/gpt-5-mini` models.
- **[PostHog project API key](https://posthog.com/docs/feature-flags/installation#how-to-obtain-your-project-api-key)**. Copy the key from Project Settings into `POSTHOG_PROJECT_API_KEY`. Set `POSTHOG_HOST` to `https://eu.i.posthog.com` for EU Cloud or your instance's ingestion URL if self-hosted. The default is `https://us.i.posthog.com`.

## Quickstart 🚀

1. **Create the project**
   - Run `npx create-mastra@latest agent-feature-flags --template agent-feature-flags --no-install`.
   - Run `cd agent-feature-flags`.
2. **Set up the project**
   - Run `npm run setup` to install dependencies, create `.env` from `.env.example` if needed, and generate the local demo tokens.
   - Set your credentials in `.env` and [configure the PostHog demo flags](docs/posthog-setup.md).
3. **Start Mastra Studio**
   - Run `npm run dev` with the default loopback address and open [Mastra Studio](http://localhost:4111).
   - Click **Sign in**. Enter `operator@example.test` for **Email** and the value of `DEMO_ALICE_TOKEN` from `.env` for **Password**, then submit the form.
4. **Send a request**
   - Open **Agents** → **Agent Router** and start a new chat. Open **Request context**, choose **Alice** under **Request Context preset**, and click **Save**.
   - Send `The nightly sync started failing after I rotated the integration token. What should I check?` With the demo flags configured, the reply includes troubleshooting steps and the labels `support-agent-v2` and `beta`.
   - If the router reports a routing error, run the same message through the [support workflow in Studio](docs/support-demo.md#run-the-workflow-in-studio) to see the structured decisions.

## Try it out

- Run the support workflow as Alice, Bob, and Charlie to see how the same request selects different agent, model, tool, and workflow settings. [Compare the three profiles](docs/support-demo.md#expected-assignments).
- Ask Bob and Charlie to analyze the sample document. Look for the document tool call in Bob's run. Charlie's assignment leaves the tool disabled. [Run the document example](docs/support-demo.md#try-the-document-tool).
- Send the same request with each profile's bearer token and compare the returned `agentId` and `decisions`. [Call the HTTP endpoint](docs/support-demo.md#call-the-http-endpoint).
- Change a percentage rollout, then flip the kill switch. Compare a fresh run's stable fallback with a saved beta run that stops at its next checkpoint. [Walk through rollout and rollback](docs/rollout-and-rollback.md).

## Customization

- Ask your coding agent, “Explore how the router selects registered agents and propose a plan to roll out a second version of my agent to one organization before making any changes.” The support demo's policy is in [`src/configs/support-routing.ts`](src/configs/support-routing.ts).
- Add a boolean or multivariate flag to select a model or tool in your own agent. [Reuse the flag routing](docs/rollout-and-rollback.md#reuse-the-flag-routing).

## Deployment

Configure managed storage, environment variables, and telemetry before deploying. [Deploy to Mastra Platform](docs/deployment.md).

## About Mastra templates

This is an official Mastra template. Official templates live in the Mastra monorepo and sync to standalone repositories. [Browse the Mastra templates directory](https://github.com/mastra-ai/mastra/tree/main/templates).

[Want to contribute?](https://github.com/mastra-ai/mastra/blob/main/CONTRIBUTING.md)
