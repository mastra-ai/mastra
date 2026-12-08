import { describe, expect, it } from 'vitest'
import { buildSetupPrompt } from './build-setup-prompt'
import type { ConnectMode, Family } from './families'

const MD_URL = 'https://mastra.ai/integrations/vectors/pinecone.md'

function build(family: Family, connect: ConnectMode = 'none', product = 'Acme') {
  return buildSetupPrompt({ product, mdUrl: MD_URL, family, connect })
}

function stepNumbers(paragraphs: string[]): number[] {
  return paragraphs.flatMap(paragraph => {
    const match = /^(\d+)\. /.exec(paragraph)
    return match ? [Number(match[1])] : []
  })
}

describe('buildSetupPrompt', () => {
  it('uses the .md URL verbatim', () => {
    expect(build('vector')[1]).toBe(`Read this guide first and follow it exactly: ${MD_URL}`)
  })

  it('numbers steps 1-5 without a Connect step', () => {
    expect(stepNumbers(build('storage'))).toEqual([1, 2, 3, 4, 5])
  })

  it.each<ConnectMode>(['additive', 'alternative', 'only'])(
    'numbers steps 1-6 with the Connect step as 2 (%s)',
    mode => {
      const paragraphs = build(mode === 'only' ? 'connect' : 'deploy', mode)
      expect(stepNumbers(paragraphs)).toEqual([1, 2, 3, 4, 5, 6])
      const connectStep = paragraphs.find(paragraph => paragraph.startsWith('2. '))
      expect(connectStep).toContain('mastra connect add')
    },
  )

  it('never contains integration install commands, @mastra package names, or provider IDs after connect add', () => {
    const families: Family[] = [
      'framework',
      'agentic-ui',
      'storage',
      'vector',
      'voice',
      'observability',
      'auth',
      'deploy',
      'channel',
      'workspace',
      'tool',
      'connect',
    ]
    for (const family of families) {
      for (const mode of ['none', 'additive', 'alternative', 'only'] as const) {
        const text = build(family, mode).join('\n')
        expect(text).not.toMatch(/npm install|pnpm add|yarn add|@mastra\//)
        expect(text).not.toMatch(/connect add [a-z]/)
      }
    }
  })

  it('framework', () => {
    expect(build('framework', 'none', 'Next.js')).toMatchInlineSnapshot(`
      [
        "Set up Next.js in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, follow the guide's steps to create or open the app and add Mastra to it. When a step runs \`mastra init\`, run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\` instead so it doesn't prompt, and ask me which model provider to use.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "4. Connect Mastra to the app as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Typically: run the app's dev server and send a message to the agent through the route or UI the guide creates.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('agentic-ui', () => {
    expect(build('agentic-ui', 'none', 'Assistant UI')).toMatchInlineSnapshot(`
      [
        "Set up Assistant UI in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. For a new project run \`npm create mastra@latest <project-name> -- --llm <provider>\`; for an existing app run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\`. Don't run either without the flags, because they prompt interactively.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "4. Wire the UI to the Mastra agent as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Typically: run the app and confirm agent responses stream into the UI.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('storage', () => {
    expect(build('storage', 'none', 'libSQL')).toMatchInlineSnapshot(`
      [
        "Set up libSQL in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. For a new project run \`npm create mastra@latest <project-name> -- --llm <provider>\`; for an existing app run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\`. Don't run either without the flags, because they prompt interactively.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "4. Register the store as \`storage\` on the \`Mastra\` instance in src/mastra/index.ts, as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Run the guide's verification step. Usually that's a short script that saves a test thread through the store, reads it back, and prints \`Storage works\`. For stores that only hold traces, send a message to an agent in Studio and confirm the trace appears.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('vector', () => {
    expect(build('vector', 'none', 'Pinecone')).toMatchInlineSnapshot(`
      [
        "Set up Pinecone in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. For a new project run \`npm create mastra@latest <project-name> -- --llm <provider>\`; for an existing app run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\`. Don't run either without the flags, because they prompt interactively.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "4. Create the vector store as the guide shows and register it under \`vectors\` on the \`Mastra\` instance (or pass it to \`Memory\` for semantic recall).",
        "5. Verify the setup as the guide's verification section describes. Typically: run the guide's verification script, which upserts one vector into a test index, queries it back, and prints \`Vector store works\`.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('voice', () => {
    expect(build('voice', 'none', 'Deepgram')).toMatchInlineSnapshot(`
      [
        "Set up Deepgram in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. For a new project run \`npm create mastra@latest <project-name> -- --llm <provider>\`; for an existing app run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\`. Don't run either without the flags, because they prompt interactively.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "4. Create the voice provider and connect it to your agent or app as the guide shows. If the guide documents more than one voice setup, such as batch speech and realtime, ask me which one I want and set up only that voice setup.",
        "5. Verify the setup as the guide's verification section describes. Run the guide's verification step, usually a short script that calls the speech, transcription, or realtime method the provider supports, and confirm audio or a transcript comes back.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('observability', () => {
    expect(build('observability', 'none', 'Langfuse')).toMatchInlineSnapshot(`
      [
        "Set up Langfuse in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. For a new project run \`npm create mastra@latest <project-name> -- --llm <provider>\`; for an existing app run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\`. Don't run either without the flags, because they prompt interactively.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "4. Add the exporter to the \`observability\` config on the \`Mastra\` instance, as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Run the guide's verification step: start the dev server, send an agent a message in Studio, and confirm the trace shows up in the destination the guide names.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('auth', () => {
    expect(build('auth', 'none', 'Auth0')).toMatchInlineSnapshot(`
      [
        "Set up Auth0 in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. For a new project run \`npm create mastra@latest <project-name> -- --llm <provider>\`; for an existing app run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\`. Don't run either without the flags, because they prompt interactively.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "4. Register the auth provider under \`server.auth\` on the \`Mastra\` instance, as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Run the guide's verification step: confirm a request to a protected route such as /api/agents without credentials is rejected, then ask me for a valid token and confirm the same request succeeds.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('deploy', () => {
    expect(build('deploy', 'none', 'Vercel')).toMatchInlineSnapshot(`
      [
        "Set up Vercel in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. For a new project run \`npm create mastra@latest <project-name> -- --llm <provider>\`; for an existing app run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\`. Don't run either without the flags, because they prompt interactively.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "4. Make the build, deployment, or worker changes the guide describes for Vercel. Don't deploy or create paid infrastructure without asking me first.",
        "5. Verify the setup as the guide's verification section describes. If this needs a running deployment, wait until I confirm it's deployed. Then run the checks in the guide's verification section, for example calling the deployed server's health and agents endpoints or running the workflow the guide names, and confirm the expected result.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('channel', () => {
    expect(build('channel', 'none', 'WhatsApp')).toMatchInlineSnapshot(`
      [
        "Set up WhatsApp in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. For a new project run \`npm create mastra@latest <project-name> -- --llm <provider>\`; for an existing app run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\`. Don't run either without the flags, because they prompt interactively.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "4. Register the channel adapter or signal source as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Run the guide's test step. Ask me to send the test message or trigger the event it describes, because that happens in the external service, then confirm the agent responds.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('workspace', () => {
    expect(build('workspace', 'none', 'E2B')).toMatchInlineSnapshot(`
      [
        "Set up E2B in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. For a new project run \`npm create mastra@latest <project-name> -- --llm <provider>\`; for an existing app run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\`. Don't run either without the flags, because they prompt interactively.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "4. Add E2B to the agent or workspace as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Run the guide's verification step, usually a short script or Studio action that performs one minimal operation, such as running a command in the sandbox, opening a page in the browser, or writing and reading back a test file, and confirm it succeeds.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('tool', () => {
    expect(build('tool', 'none', 'Firecrawl')).toMatchInlineSnapshot(`
      [
        "Set up Firecrawl in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. For a new project run \`npm create mastra@latest <project-name> -- --llm <provider>\`; for an existing app run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\`. Don't run either without the flags, because they prompt interactively.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "4. Add the Firecrawl tools to an agent as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Typically: ask the agent in Studio to do something that needs one of the Firecrawl tools and confirm the tool is called.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('connect family with connect only', () => {
    expect(build('connect', 'only', 'Linear')).toMatchInlineSnapshot(`
      [
        "Set up Linear in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. For a new project run \`npm create mastra@latest <project-name> -- --llm <provider>\`; for an existing app run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\`. Don't run either without the flags, because they prompt interactively.",
        "2. First complete the prerequisites in the guide's Connect section as written. Then ask me to run each \`mastra connect add\` command from that section myself, because it signs in to the Mastra platform and may ask for credentials or open a browser, and wait until I confirm before continuing.",
        "3. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "4. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "5. Give an agent the Linear tools as the guide shows.",
        "6. Ask the agent in Studio to use one of the Linear tools and confirm it's called.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('connect additive (directory family kept)', () => {
    expect(build('auth', 'additive', 'Clerk')).toMatchInlineSnapshot(`
      [
        "Set up Clerk in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. For a new project run \`npm create mastra@latest <project-name> -- --llm <provider>\`; for an existing app run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\`. Don't run either without the flags, because they prompt interactively.",
        "2. This guide also has a Mastra Connect section that adds to the setup below. Ask me whether I want it too, and wait for my answer. If I do, complete the prerequisites in the guide's Connect section as written. Then ask me to run each \`mastra connect add\` command from that section myself, because it signs in to the Mastra platform and may ask for credentials or open a browser, and wait until I confirm before continuing.",
        "3. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "4. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "5. Register the auth provider under \`server.auth\` on the \`Mastra\` instance, as the guide shows.",
        "6. Verify the setup as the guide's verification section describes. Run the guide's verification step: confirm a request to a protected route such as /api/agents without credentials is rejected, then ask me for a valid token and confirm the same request succeeds.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('connect alternative (directory family kept)', () => {
    expect(build('channel', 'alternative', 'Slack')).toMatchInlineSnapshot(`
      [
        "Set up Slack in my Mastra project.",
        "Read this guide first and follow it exactly: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input or open a browser sign-in, use flags that answer it or ask me to run it myself. Don't pick \`mastra\` as the model provider: it opens a browser sign-in.",
        "1. Find the Mastra project: look for a package.json with Mastra dependencies and a mastra/index.ts (usually src/mastra/index.ts). If there isn't one, ask me whether to create a new project or add Mastra to the current app, and which model provider to use. For a new project run \`npm create mastra@latest <project-name> -- --llm <provider>\`; for an existing app run \`npx mastra@latest init --dir src/ --components agents,tools,workflows --llm <provider> --example\`. Don't run either without the flags, because they prompt interactively.",
        "2. This guide has a Mastra Connect section and a self-managed setup section. Tell me what each one covers, as the guide explains it, ask me which I want, and wait for my answer. In the steps below, follow only the guide sections that apply to my choice. For Connect, complete the prerequisites in the guide's Connect section as written. Then ask me to run each \`mastra connect add\` command from that section myself, because it signs in to the Mastra platform and may ask for credentials or open a browser, and wait until I confirm before continuing.",
        "3. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "4. Add any environment variables the guide lists that aren't set yet, and the model provider API key if it isn't set, to .env. Ask me for the values. Never invent credentials.",
        "5. Register the channel adapter or signal source as the guide shows.",
        "6. Verify the setup as the guide's verification section describes. Run the guide's test step. Ask me to send the test message or trigger the event it describes, because that happens in the external service, then confirm the agent responds.",
        "Only make the changes the guide describes. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })
})
