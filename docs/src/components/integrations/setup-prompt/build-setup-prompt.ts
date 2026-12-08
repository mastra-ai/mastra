import type { ConnectMode, Family } from './families'

interface FamilyLines {
  register: string
  verify: string
}

const INIT_FLAGS = '--dir src/ --components agents,tools,workflows --llm <provider> --example'

const NEW_PROJECT_FROM_GUIDE =
  "If there isn't one, follow the guide's steps to create or open the app and add Mastra to it. " +
  `When a step runs \`mastra init\`, run \`npx mastra@latest init ${INIT_FLAGS}\` instead so it doesn't prompt, and ask me which model provider to use.`

const NEW_PROJECT_ASK =
  "If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. " +
  'For a new project run `npm create mastra@latest <project-name> -- --llm <provider>`; ' +
  `for an existing app run \`npx mastra@latest init ${INIT_FLAGS}\`. ` +
  "Don't run either without the flags, because they prompt interactively."

const CONNECT_STEPS =
  "complete the prerequisites in the guide's Connect section as written. " +
  'Then ask me to run each `mastra connect add` command from that section myself, because it signs in to the Mastra platform and may ask for credentials or open a browser, ' +
  'and wait until I confirm before continuing.'

const CONNECT_ADDITIVE =
  'This guide also has a Mastra Connect section that adds to the setup below. Ask me whether I want it too, and wait for my answer. ' +
  `If I do, ${CONNECT_STEPS}`

const CONNECT_ALTERNATIVE =
  'This guide has a Mastra Connect section and a self-managed setup section. Tell me what each one covers, as the guide explains it, ask me which I want, and wait for my answer. ' +
  'In the steps below, follow only the guide sections that apply to my choice. ' +
  `For Connect, ${CONNECT_STEPS}`

const CONNECT_ONLY = `First ${CONNECT_STEPS}`

const CONNECT_TEXT: Record<Exclude<ConnectMode, 'none'>, string> = {
  additive: CONNECT_ADDITIVE,
  alternative: CONNECT_ALTERNATIVE,
  only: CONNECT_ONLY,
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
          "Run the guide's verification step: confirm a request to a protected route such as /api/agents without credentials is rejected, then ask me for a valid token and confirm the same request succeeds.",
      }
    case 'deploy':
      return {
        register: `Make the build, deployment, or worker changes the guide describes for ${product}. Don't deploy or create paid infrastructure without asking me first.`,
        verify:
          "If this needs a running deployment, wait until I confirm it's deployed. Then run the checks in the guide's verification section, for example calling the deployed server's health and agents endpoints or running the workflow the guide names, and confirm the expected result.",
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
}): string[] {
  const { product, mdUrl, family, connect } = input
  const lines = familyLines(family, product)
  const newProject = family === 'framework' ? NEW_PROJECT_FROM_GUIDE : NEW_PROJECT_ASK

  const steps = [
    `Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). ${newProject}`,
    ...(connect === 'none' ? [] : [CONNECT_TEXT[connect]]),
    "Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
    "Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
    lines.register,
    family === 'connect'
      ? lines.verify
      : `Verify the setup as the guide's verification section describes. ${lines.verify}`,
  ]

  return [
    `Set up ${product} in my Mastra project.`,
    `Read this guide first and follow it exactly: ${mdUrl}`,
    "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick `mastra` as the model provider: it opens a browser sign-in.",
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
  ]
}
