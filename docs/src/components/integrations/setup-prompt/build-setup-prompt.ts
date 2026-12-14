import type { ConnectMode, Family, ProjectMode } from './families'

interface FamilyLines {
  register: string
  verify: string
}

const GETTING_STARTED_URL = 'https://mastra.ai/docs.md'
const GATEWAY_URL = 'https://mastra.ai/docs/mastra-platform/gateway/quickstart.md'

const MERGE_EXISTING =
  'Add to the existing `Mastra` instance, agents, and config files, and keep what they already contain. Never replace a whole file with one the guide shows in full. '

const VERIFY_HANDOFF =
  "If a check needs something you can't do yourself, such as my credentials, a deployment, or an external event, tell me exactly what to run or trigger and what result to expect."

const CONNECT_BENEFITS =
  'the Mastra platform stores the credentials and refreshes OAuth tokens, so the app keeps no provider secrets and connections can change without code changes.'

interface ConnectStepNumbers {
  install: number
  env: number
  register: number
}

function connectSteps({ install, env, register }: ConnectStepNumbers): string {
  return (
    `include the packages and environment variables from the guide's Connect section, and from the Connect setup page it links to, in steps ${install} and ${env}. ` +
    `After step ${env}, ask me to run each \`mastra connect add\` command from that section myself, because it signs in to the Mastra platform and may open a browser or ask for the provider credentials, ` +
    `and wait until I confirm before step ${register}.`
  )
}

function connectText(mode: Exclude<ConnectMode, 'none'>, numbers: ConnectStepNumbers): string {
  switch (mode) {
    case 'additive':
      return (
        `This guide also has a Mastra Connect section that adds to its main setup. Recommend it to me: ${CONNECT_BENEFITS} ` +
        `Ask me whether I want it, and wait for my answer. If I do, ${connectSteps(numbers)}`
      )
    case 'alternative':
      return (
        'This guide offers Mastra Connect and a self-managed setup. Tell me what each one covers, as the guide explains it, and recommend Connect: ' +
        `${CONNECT_BENEFITS} Ask me which I want and wait for my answer. ` +
        'In the steps below, follow only the guide sections that apply to my choice. ' +
        `For Connect, ${connectSteps(numbers)}`
      )
    case 'only':
      return `Set up Mastra Connect: ${connectSteps(numbers)}`
  }
}

function familyLines(family: Family, product: string): FamilyLines {
  switch (family) {
    case 'storage':
      return {
        register:
          'Register the store as `storage` on the `Mastra` instance in src/mastra/index.ts, as the guide shows.',
        verify:
          "Run the guide's verification step. Usually that's a short script that saves a test thread through the store, reads it back, and prints `Storage works`. For stores that only hold traces, send a message to an agent in Studio and confirm the trace appears.",
      }
    case 'vector':
      return {
        register:
          'Create the vector store as the guide shows and register it under `vectors` on the `Mastra` instance (or pass it to `Memory` for semantic recall).',
        verify:
          "Typically: run the guide's verification script, which upserts one vector into a test index, queries it back, and prints `Vector store works`.",
      }
    case 'voice':
      return {
        register:
          'Create the voice provider and connect it to your agent or app as the guide shows. If the guide documents more than one voice setup, such as batch speech and realtime, ask me which one I want and set up only that voice setup.',
        verify:
          "Run the guide's verification step, usually a short script that calls the speech, transcription, or realtime method the provider supports, and confirm audio or a transcript comes back.",
      }
    case 'observability':
      return {
        register: 'Add the exporter to the `observability` config on the `Mastra` instance, as the guide shows.',
        verify: `Run the guide's verification step: start the dev server, send an agent a message in Studio, and confirm the trace shows up in the destination the guide names.`,
      }
    case 'auth':
      return {
        register: 'Register the auth provider under `server.auth` on the `Mastra` instance, as the guide shows.',
        verify:
          "Run the guide's verification step: confirm a request to a protected route such as /api/agents without credentials is rejected. Then ask me to send the same request with a valid token myself and tell you whether it succeeds.",
      }
    case 'deploy':
      return {
        register: `Make the build, deployment, or worker changes the guide describes for ${product}. Don't deploy or create paid infrastructure without asking me first.`,
        verify:
          "If this needs a running deployment, wait until I confirm it's deployed. Then run the checks in the guide's verification section, for example calling the agents endpoint (and a health route where the guide has one) or running the workflow the guide names, and confirm the expected result.",
      }
    case 'framework':
      return {
        register: 'Connect Mastra to the app as the guide shows.',
        verify:
          "Typically: run the app's dev server and send a message to the agent through the route or UI the guide creates.",
      }
    case 'agentic-ui':
      return {
        register: 'Wire the UI to the Mastra agent as the guide shows.',
        verify: 'Typically: run the app and confirm agent responses stream into the UI.',
      }
    case 'channel':
      return {
        register: 'Register the channel adapter or signal source as the guide shows.',
        verify:
          "Run the guide's test step. Ask me to send the test message or trigger the event it describes, because that happens in the external service, then confirm the agent responds.",
      }
    case 'workspace':
      return {
        register: `Add ${product} to the agent or workspace as the guide shows.`,
        verify:
          "Run the guide's verification step, usually a short script or Studio action that performs one minimal operation, such as running a command in the sandbox, opening a page in the browser, or writing and reading back a test file, and confirm it succeeds.",
      }
    case 'tool':
      return {
        register: `Add the ${product} tools to an agent as the guide shows.`,
        verify: `Typically: ask the agent in Studio to do something that needs one of the ${product} tools and confirm the tool is called.`,
      }
    case 'connect':
      return {
        register: `Give an agent the ${product} tools as the guide shows.`,
        verify: `Ask the agent in Studio to use one of the ${product} tools and confirm it's called.`,
      }
  }
}

/**
 * Builds the setup prompt for an integration page as one string per paragraph.
 * Numbered steps carry their number in the text because CopyPrompt turns list items into bullets.
 */
export function buildSetupPrompt(input: {
  product: string
  mdUrl: string
  family: Family
  connect: ConnectMode
  project?: ProjectMode
}): string[] {
  const { product, mdUrl, family, connect, project = 'existing' } = input
  const lines = familyLines(family, product)

  const projectStep =
    project === 'new'
      ? 'This guide creates the project it uses. If I already have a Mastra project, ask me whether to add ' +
        `${product} to it, adapting the guide's steps to the existing code, or to create the project the guide describes, and wait for my answer. ` +
        'If you add it to an existing project: ' +
        MERGE_EXISTING +
        "When creating the project, run the guide's setup commands with the flags it shows."
      : family === 'framework'
        ? `Find the ${product} app and check whether it already uses Mastra: a package.json with Mastra dependencies and a file that creates the \`Mastra\` instance (usually src/mastra/index.ts). ` +
          "If it doesn't, add Mastra to the app yourself by making the changes the guide's setup steps produce, instead of running scaffolding commands. " +
          MERGE_EXISTING +
          `The getting started guide at ${GETTING_STARTED_URL} shows what a Mastra project contains.`
        : 'Find the Mastra project: a package.json with Mastra dependencies and the file that creates the `Mastra` instance (usually src/mastra/index.ts). ' +
          `Read it and the agents, and work out what to change to add ${product} to the existing code. ` +
          'Make the edits yourself instead of running scaffolding commands. ' +
          MERGE_EXISTING +
          `If there's no Mastra project yet, stop and point me to the getting started guide at ${GETTING_STARTED_URL}.`
  const planStep =
    'Before changing anything, tell me your plan in a few lines: the project you will change, the option you chose where the guide offers more than one, ' +
    'the packages you will install, the environment variables needed, and the files you will edit. Wait for my OK.'
  const installStep =
    "Install the packages the guide lists with the project's package manager, skipping any that are already installed."
  const envStep =
    "List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. " +
    "Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. " +
    'Keep the models the project already uses, and ask me before changing one. ' +
    'If the project has no model provider key yet, suggest Mastra Gateway: a single `MASTRA_GATEWAY_API_KEY` from the Mastra platform reaches OpenAI, Anthropic, Google, and other providers through `mastra/<provider>/<model>` model IDs. ' +
    `Setup takes a few minutes: ${GATEWAY_URL}`
  const verifyStep =
    family === 'connect'
      ? `${lines.verify} ${VERIFY_HANDOFF}`
      : `Verify the setup as the guide's verification section describes. ${lines.verify} ${VERIFY_HANDOFF}`

  const laterSteps = [planStep, installStep, envStep, lines.register, verifyStep]
  // The Connect step is step 2, so later steps start at 3.
  const numberOf = (step: string) => laterSteps.indexOf(step) + 3
  const steps = [
    projectStep,
    ...(connect === 'none'
      ? []
      : [
          connectText(connect, {
            install: numberOf(installStep),
            env: numberOf(envStep),
            register: numberOf(lines.register),
          }),
        ]),
    ...laterSteps,
  ]

  return [
    project === 'new'
      ? `Set up ${product} with Mastra.`
      : family === 'framework'
        ? `Add Mastra to my ${product} app.`
        : `Add ${product} to my Mastra project.`,
    `Read this guide first and follow it: ${mdUrl}`,
    "Installed Mastra packages often include more docs for coding agents in the package's dist/docs folder, starting with dist/docs/SKILL.md.",
    "Don't ask me about anything I've already told you in this conversation, and treat choices I've made as decided. " +
      'If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.',
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    "Only make the changes the guide describes, adapted to the existing code. When you're done, end with this summary: " +
      'files changed; packages installed; environment variables I still need to add; commands I need to run myself; ' +
      'and the verification result (passed, failed, or not run, with the reason).',
  ]
}
