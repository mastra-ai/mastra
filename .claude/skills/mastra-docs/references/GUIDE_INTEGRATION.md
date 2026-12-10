# Integrations page styleguide

Use this file for every page under `docs/src/content/en/integrations`. These pages explain how Mastra works with an external product, provider, library, framework, ecosystem, or deployment target.

## Goal

- Explain the Mastra-specific integration path.
- Take readers from the required starting point to a working result when setup is involved.
- Cover the provider-specific setup and behavior needed for that path.

## Titles and navigation

The common frontmatter pattern is `$PRODUCT | $SIDEBAR_CATEGORY`. Use the product or integration name as the H1.

```mdx
---
title: '$PRODUCT | $CATEGORY'
description: 'Use $PRODUCT with Mastra to $OUTCOME.'
---

# $PRODUCT
```

Follow the established pattern in the relevant integration category. Do not add `Using`, `Deploy Mastra to`, or another fixed prefix solely to satisfy a template.

Update `docs/src/content/en/integrations/sidebars.js` when adding or renaming an integration.

## Choose the page structure

Scaffold the page from `.claude/skills/mastra-docs/templates/integration.md`, then adapt it to the category below.

Apart from the guide-then-reference order in [Setup checklist](#setup-checklist) for pages that document an API, integration pages do not share one mandatory section order. Use a feature-oriented structure for independent capabilities and the task sequence in `STYLEGUIDE.md` when actions depend on earlier setup.

Integration tasks commonly add external-service setup, Mastra registration, production constraints, and verification in the destination product. Use only the sections the page needs.

## Setup checklist

Every handwritten integration page must have:

1. A one-paragraph intro that says what the integration does in Mastra.
2. An install command for every `@mastra/*` package and required third-party SDK, in a `bash npm2yarn` block. Deploy pages without a deployer package state what is installed instead.
3. The credentials and environment variables, with the exact names the package reads. Never show real values.
4. Mastra registration code with the file path in the code-fence title, for example `title="src/mastra/index.ts"`.
5. A verification step under an H2 or H3 heading whose text contains "Verify" or "Test" (for example `## Verify the setup` or `## Test in Studio`), with the expected result.
6. The category items listed in [Integration categories](#integration-categories).
7. A `## Related` section when the links help the reader. Keep existing ones.

An integration page is the only page for its provider, so API reference content stays on it instead of moving to `/reference`. Every page that documents an API (constructor options, properties, methods, factory functions, response types, events) leads with the guide and puts the reference after it:

1. The guide: intro, `## Installation`, `## Usage` (credentials, registration, and end-to-end examples such as adding memory to an agent), and the verification heading (`## Verify the setup`, `## Test in Studio`, or a `###` verification heading as the last subsection of Usage).
   Further setup sections may follow the verification heading, before the reference: alternative setups (for example a second class), hosting, production setup, and deployment.
2. The reference: `## Constructor parameters` (or `## Configuration` when it groups constructor parameters with other settings, `## Configuration options` when the page already uses `## Configuration` for setup, or `## <Class> parameters` when the page documents several classes), then properties, methods, response types, events, and topic sections such as error handling or best practices.
3. `## Related`, when present.

Don't put setup steps or verification after the first reference section. Reference and topic sections may still show code: a usage example for a single method or option, initialization and lifecycle, mounting into a sandbox, environment-variable tables, and filter syntax, as long as the reader doesn't need it to complete the setup. A page that covers several setups under separate H2s (for example `## Voice` and `## Realtime`) follows the same order inside each H2, one heading level down, and may end each H2 with `### Related` instead of a page-level `## Related`. Inside those H2s the reference headings move down a level too, for example `### Configuration options`. A `## Configuration` section is setup when it shows how to configure the integration and reference when it lists options in a `PropertiesTable`; don't use the same name for both on one page.

### Gold-standard pages

Compare new and edited pages against the gold standard for their category.

| Category      | Gold-standard page                                         | Status    |
| ------------- | ---------------------------------------------------------- | --------- |
| frameworks    | `express.mdx` (server adapter), `vite-react.mdx` (UI)      | confirmed |
| databases     | `libsql.mdx`                                               | confirmed |
| vectors       | `libsql.mdx`                                               | confirmed |
| voice         | `gladia.mdx`                                               | confirmed |
| observability | `langfuse.mdx`                                             | confirmed |
| auth          | `neon.mdx`                                                 | confirmed |
| deploy        | `vercel.mdx` (deployer), `kubernetes.mdx` (infrastructure) | confirmed |
| channels      | `telegram.mdx`                                             | confirmed |
| sandboxes     | `e2b.mdx`                                                  | confirmed |
| file-storage  | `amazon-s3.mdx`                                            | confirmed |
| browsers      | `stagehand.mdx`                                            | confirmed |
| tools         | `firecrawl.mdx`                                            | confirmed |
| agentic-ui    | `ai-sdk-ui.mdx`                                            | confirmed |

## Setup prompt

Every integration page, unless it opts out, shows a generated "Copy prompt" callout before its first H2, after the intro and any callouts that precede the first section. Users paste the prompt into a coding agent, which reads the page's `.md` twin and follows it to add the integration to the user's existing Mastra project. For a project that doesn't exist yet, the prompt points to the getting started guide at `https://mastra.ai/docs.md` instead of scaffolding one. Framework pages ask to add Mastra to the user's existing app instead, and pages that set `setup_prompt.project: new` follow their own project setup. That only works when the page meets the [setup checklist](#setup-checklist).

- The remark plugin in `docs/src/plugins/remark-setup-prompt/` inserts `<SetupPrompt />` before the first H2 (directly after the H1 on a page without an H2). Keep the intro and any warnings a reader needs before starting above the first H2. It runs on the integrations docs instance only and skips `integrations/index.mdx`.
- `docs/src/components/integrations/setup-prompt/` builds the text. `families.ts` maps each integrations directory to a template family, and `build-setup-prompt.ts` holds each family's registration and verification steps.
- The product name is the part of the frontmatter `title` before `|`.
- Every page with a `## Connect` section declares how Connect relates to the rest of the page in frontmatter. The Connect generator writes it on generated pages, and authors write it on handwritten ones. A Vitest corpus test fails if a page with `## Connect` doesn't declare it, if a page without `## Connect` does, or if the value isn't one of the three below:

  ```yaml
  setup_prompt:
    connect: alternative # or: additive, only
  ```

  - `only`: Connect is the whole setup. Connect-generated pages use it, and the prompt uses the `connect` family. `families.test.ts` pins the mode of every handwritten Connect page, so update its map when you add or change one.
  - `alternative`: the page offers Connect and its own setup (for example `## Connect` and `## Self-managed setup`) as two ways to set up the same integration, and the user picks one. Connect may cover more than the self-managed path, as on Slack, where Connect sets up tools and chat but the self-managed setup covers chat only. The prompt has the agent explain what each covers, as the page states it, and follow only the sections the user chooses. State on the page what each path covers.
  - `additive`: Connect adds a capability with a different purpose on top of the page's own setup, such as agent tools next to a storage adapter, exporter, or voice provider. The prompt asks whether the user wants it too.

- On `alternative` and `additive` pages the prompt recommends Connect, because the platform stores the credentials and refreshes OAuth tokens. `mastra connect add` signs in to the Mastra platform and may open a browser or ask for provider credentials, so the prompt folds the Connect section's packages and environment variables into the install and environment steps and then asks the user to run the command.
- The prompt has the agent edit the existing code itself, not run scaffolding commands such as `mastra init` or `create-mastra`. On framework pages the agent makes the changes the guide's setup steps produce. Guides can still show those commands for readers following along by hand.
- Before changing anything, the agent states its plan (project, chosen option, packages, environment variables, files) and waits for the user's OK. It adds to the existing `Mastra` instance, agents, and config files instead of replacing them with the page's full-file examples, so write those examples as additions where you can.
- The prompt never asks users to paste credentials into the chat. The agent lists the environment variables the page needs and asks the user to add them to `.env`, so use the exact variable names the package reads. When the project has no model provider key, the prompt suggests Mastra Gateway (`MASTRA_GATEWAY_API_KEY`); otherwise it keeps the project's models.
- When a check needs something the agent can't do, such as the user's credentials, a deployment, or an external event, the agent tells the user what to run or trigger and the expected result. The prompt ends with a fixed summary: files changed, packages installed, environment variables still to add, commands for the user, and the verification result.
- The prompt never contains the integration's install commands, package names, or Connect provider IDs. The agent takes them from the page, so keep them accurate there.
- Except on Connect-generated pages, the last step tells the agent to follow the page's verification section and only gives the family's usual check as a hint. Keep the verification section specific to the integration, for example the speech-to-text call for a provider that only transcribes.
- The prompt tells the agent to hand the user any command that prompts for input, opens a browser sign-in, or prints a secret such as `mastra auth tokens create`.
- Don't hand-write prompts or `CopyPrompt` blocks on integration pages. Change the family text in `build-setup-prompt.ts` instead.
- Set `setup_prompt.project: new` on a page whose own setup creates the Mastra project it uses, for example with `npm create mastra` or a separate app scaffold. The prompt then asks the user whether to add the integration to an existing Mastra project or create the one the guide describes, and doesn't point to the getting started guide. `families.test.ts` pins these pages, so update its list when you add one.

  ```yaml
  setup_prompt:
    project: new
  ```

- Set `setup_prompt: false` in the frontmatter only for a page that isn't a setup guide, such as a page that only links elsewhere. Don't combine it with `setup_prompt.connect` or `setup_prompt.project`.

## Integration categories

### Frameworks

Usually cover:

- creating or opening the framework project;
- initializing Mastra;
- connecting routes, server code, or UI code;
- running and verifying the project;
- framework-specific deployment or runtime constraints.

### Channels

Usually cover:

- service and credential prerequisites;
- provider registration;
- transport, webhook, or polling setup;
- storage or memory requirements;
- message handling and platform limitations;
- a concrete way to send or receive a test message, or, for signal sources such as `@mastra/github-signals` and `@mastra/ring-signals`, to trigger the documented event and see the agent respond.

### Databases and storage providers

Usually cover:

- the Mastra interfaces the provider implements;
- package installation and client initialization;
- registration with Mastra;
- connection, schema, or index requirements;
- persistence and deployment constraints;
- provider-specific configuration that affects behavior.

### Observability integrations

Usually cover:

- exporter or bridge selection;
- credentials and environment variables;
- registration with observability;
- supported signals;
- buffering, flushing, quotas, or serverless behavior;
- verification in the destination product.

### Authentication providers

Usually cover:

- provider-side application setup;
- callback URLs and credentials;
- Mastra provider registration;
- Studio and API route behavior;
- session, token, or authorization constraints;
- a protected-route verification step.

### Browser, sandbox, and tool providers

Usually cover:

- credentials and package setup;
- agent, workspace, or Mastra registration;
- lifecycle and cleanup;
- filesystem, process, session, or remote-runtime boundaries;
- tool availability and exclusions;
- a minimal invocation.

### Mastra Connect providers

Each product has one integration page. When a vendor sells separate products, such as Neon Postgres, Neon Functions, and Neon Object Storage, keep separate pages and add the Connect section to the page for the product its tools manage. List each page in the sidebar category that matches what the product does; use **Other providers** only when no category fits. Put `## Connect` first, then `## Self-managed setup` when a supported alternative exists. On a page whose main topic isn't Connect, such as Neon Postgres storage, put `## Connect` at the end and link it from the introduction. Add new Connect pages to the Connect page's provider grid too. Don't add a self-managed section for Connect-only providers.

`packages/connect/scripts/generate-provider-docs.ts` owns these pages:

- Simple providers have fully generated pages. Change `packages/connect/scripts/provider-docs-metadata.ts` and regenerate; don't edit the page.
- Pages with other capabilities, such as channels or authentication, are handwritten and import a generated `### Agent tools` partial from `src/components/connect/generated/`.

On a handwritten page:

1. Start with a short list of the ways to use the provider, and link each non-Connect capability to its section.
1. In `## Connect`, link the Connect setup prerequisite, then render the partial. Add Connect-specific tasks, such as `### Agent chat`, as H3 sections.
1. Put other capabilities under their own H2, such as `## Server authentication`. Use `## Self-managed setup` only for an alternative way to do the same task as Connect, such as running your own Slack app.
1. Name each connection ID and credential type. When one provider needs separate connections, such as Slack's `slack` and `slack-channels`, say so before the steps.

Link the full tool list in `/reference/connect/providers` instead of repeating it. See `packages/connect/scripts/README.md` for regeneration.

## Deployment integrations

Use the following guidance for pages under `/integrations/deploy`.

A deployment page should:

- move a working Mastra application onto one supported target;
- explain the deployment path that applies to that target;
- cover runtime, persistence, networking, security, and observability constraints that affect the result.

The common title pattern is `$PLATFORM | Deploy`. The H1 may be the platform name, `$PLATFORM Deployer`, or the specific deployment product.

```mdx
---
title: '$PLATFORM | Deploy'
description: 'Deploy a Mastra application to $PLATFORM.'
---

# $PLATFORM
```

Open with what gets deployed and how the platform runs it. Add a scope note when the page covers only one path, such as the Mastra server rather than a framework adapter.

### Mastra deployer package

When Mastra provides an `@mastra/deployer-*` package, cover:

- package installation;
- registration in the Mastra configuration;
- generated output or build behavior;
- platform connection and deployment;
- optional deployer overrides;
- the matching deployer reference page.

### Framework or server deployment

When readers deploy through a framework adapter or existing server, cover:

- supported build and start commands;
- server adapter or framework requirements;
- route prefixes and public endpoints;
- environment variables;
- platform configuration files;
- process and filesystem assumptions.

Do not invent a Mastra deployer setup when none exists.

### Container or infrastructure deployment

For virtual machines, containers, Kubernetes, or similar infrastructure, cover:

- the build artifact;
- container command and exposed port;
- health checks;
- persistent storage and external services;
- ingress and authentication;
- scaling and process-role constraints;
- graceful shutdown or recovery behavior when relevant.

### Workflow runner integration

When an external platform executes Mastra workflows, cover:

- how Mastra workflow and step semantics map to the runner;
- required packages and service setup;
- registration and serving endpoints;
- event keys, signing keys, or development-mode controls;
- retries, memoization, suspension, and observability behavior;
- local and production execution.

### Platform constraints

Address constraints that change how Mastra behaves:

- ephemeral filesystems;
- cold starts and execution duration;
- serverless process termination;
- public and private networking;
- required ports and route prefixes;
- hosted storage requirements;
- worker roles and scaling limits;
- environment variable injection;
- observability flushing;
- browser or sandbox runtime support.

State the consequence and required action. Link to an alternative deployment pattern when the platform cannot support a feature.

### Deployment security and verification

- Require authentication before exposing Mastra endpoints or Studio publicly.
- Document secret and token requirements without showing real credentials.
- Put disabled signature verification, public callbacks, or broad Studio access in warnings.
- Verify the deployment through an endpoint, Studio route, workflow run, health check, log, or platform dashboard.
- State the expected result.

Put verification under its own H2 or H3 heading whose text contains "Verify" or "Test" (for example `## Verify the deployment`), and state the expected result.
