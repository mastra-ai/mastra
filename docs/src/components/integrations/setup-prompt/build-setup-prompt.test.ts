import { describe, expect, it } from 'vitest'
import { buildSetupPrompt } from './build-setup-prompt'
import type { ConnectMode, Family, ProjectMode } from './families'

const MD_URL = 'https://mastra.ai/integrations/vectors/pinecone.md'

function build(family: Family, connect: ConnectMode = 'none', product = 'Acme', project: ProjectMode = 'existing') {
  return buildSetupPrompt({ product, mdUrl: MD_URL, family, connect, project })
}

function stepNumbers(paragraphs: string[]): number[] {
  return paragraphs.flatMap(paragraph => {
    const match = /^(\d+)\. /.exec(paragraph)
    return match ? [Number(match[1])] : []
  })
}

describe('buildSetupPrompt', () => {
  it('uses the .md URL verbatim', () => {
    expect(build('vector')[1]).toBe(`Read this guide first and follow it: ${MD_URL}`)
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

  it('targets an existing project, keeps credentials out of the chat, and recommends Gateway and Connect', () => {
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
      for (const [connect, project] of [
        ['none', 'existing'],
        ['additive', 'existing'],
        ['alternative', 'existing'],
        ['only', 'existing'],
        ['none', 'new'],
        ['additive', 'new'],
      ] as const) {
        const text = buildSetupPrompt({ product: 'Acme', mdUrl: MD_URL, family, connect, project }).join('\n')
        expect(text).not.toMatch(
          /mastra init|mastra@latest init|create mastra|create-mastra|scaffolding commands such as|--llm|Ask me for the values|ask me for a valid token|Don't pick `mastra`/,
        )
        if (project === 'new') expect(text).not.toContain('https://mastra.ai/docs.md')
        else expect(text).toContain('https://mastra.ai/docs.md')
        expect(text).toContain('print a secret')
        expect(text).toContain("Don't ask me to paste credentials into the chat")
        expect(text).toContain('MASTRA_GATEWAY_API_KEY')
        if (connect === 'additive' || connect === 'alternative') expect(text).toMatch(/recommend (it to me|Connect)/i)
      }
    }
  })

  it('lets guides that create their own project create it, without the getting started link', () => {
    const paragraphs = build('agentic-ui', 'none', 'Assistant UI', 'new')
    expect(paragraphs[0]).toBe('Set up Assistant UI with Mastra.')
    expect(paragraphs[3]).toMatch(/^1\. This guide creates the project it uses\./)
    expect(stepNumbers(build('deploy', 'additive', 'Render', 'new'))).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('frames framework pages as adding Mastra to the app, not stopping without a Mastra project', () => {
    const paragraphs = build('framework', 'none', 'Next.js')
    expect(paragraphs[0]).toBe('Add Mastra to my Next.js app.')
    expect(paragraphs.join('\n')).not.toContain('stop and point me')
  })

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
        "Add Mastra to my Next.js app.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Next.js app and check whether it already uses Mastra: a package.json with Mastra dependencies and a file that creates the \`Mastra\` instance (usually src/mastra/index.ts). If it doesn't, add Mastra to the app yourself by making the changes the guide's setup steps produce, instead of running scaffolding commands. The getting started guide at https://mastra.ai/docs.md shows what a Mastra project contains.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "4. Connect Mastra to the app as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Typically: run the app's dev server and send a message to the agent through the route or UI the guide creates.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('agentic-ui', () => {
    expect(build('agentic-ui', 'none', 'Assistant UI')).toMatchInlineSnapshot(`
      [
        "Add Assistant UI to my Mastra project.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Mastra project: a package.json with Mastra dependencies and the file that creates the \`Mastra\` instance (usually src/mastra/index.ts). Read it and the agents, and work out what to change to add Assistant UI to the existing code. Make the edits yourself instead of running scaffolding commands. If there's no Mastra project yet, stop and point me to the getting started guide at https://mastra.ai/docs.md.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "4. Wire the UI to the Mastra agent as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Typically: run the app and confirm agent responses stream into the UI.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('storage', () => {
    expect(build('storage', 'none', 'libSQL')).toMatchInlineSnapshot(`
      [
        "Add libSQL to my Mastra project.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Mastra project: a package.json with Mastra dependencies and the file that creates the \`Mastra\` instance (usually src/mastra/index.ts). Read it and the agents, and work out what to change to add libSQL to the existing code. Make the edits yourself instead of running scaffolding commands. If there's no Mastra project yet, stop and point me to the getting started guide at https://mastra.ai/docs.md.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "4. Register the store as \`storage\` on the \`Mastra\` instance in src/mastra/index.ts, as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Run the guide's verification step. Usually that's a short script that saves a test thread through the store, reads it back, and prints \`Storage works\`. For stores that only hold traces, send a message to an agent in Studio and confirm the trace appears.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('vector', () => {
    expect(build('vector', 'none', 'Pinecone')).toMatchInlineSnapshot(`
      [
        "Add Pinecone to my Mastra project.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Mastra project: a package.json with Mastra dependencies and the file that creates the \`Mastra\` instance (usually src/mastra/index.ts). Read it and the agents, and work out what to change to add Pinecone to the existing code. Make the edits yourself instead of running scaffolding commands. If there's no Mastra project yet, stop and point me to the getting started guide at https://mastra.ai/docs.md.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "4. Create the vector store as the guide shows and register it under \`vectors\` on the \`Mastra\` instance (or pass it to \`Memory\` for semantic recall).",
        "5. Verify the setup as the guide's verification section describes. Typically: run the guide's verification script, which upserts one vector into a test index, queries it back, and prints \`Vector store works\`.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('voice', () => {
    expect(build('voice', 'none', 'Deepgram')).toMatchInlineSnapshot(`
      [
        "Add Deepgram to my Mastra project.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Mastra project: a package.json with Mastra dependencies and the file that creates the \`Mastra\` instance (usually src/mastra/index.ts). Read it and the agents, and work out what to change to add Deepgram to the existing code. Make the edits yourself instead of running scaffolding commands. If there's no Mastra project yet, stop and point me to the getting started guide at https://mastra.ai/docs.md.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "4. Create the voice provider and connect it to your agent or app as the guide shows. If the guide documents more than one voice setup, such as batch speech and realtime, ask me which one I want and set up only that voice setup.",
        "5. Verify the setup as the guide's verification section describes. Run the guide's verification step, usually a short script that calls the speech, transcription, or realtime method the provider supports, and confirm audio or a transcript comes back.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('observability', () => {
    expect(build('observability', 'none', 'Langfuse')).toMatchInlineSnapshot(`
      [
        "Add Langfuse to my Mastra project.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Mastra project: a package.json with Mastra dependencies and the file that creates the \`Mastra\` instance (usually src/mastra/index.ts). Read it and the agents, and work out what to change to add Langfuse to the existing code. Make the edits yourself instead of running scaffolding commands. If there's no Mastra project yet, stop and point me to the getting started guide at https://mastra.ai/docs.md.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "4. Add the exporter to the \`observability\` config on the \`Mastra\` instance, as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Run the guide's verification step: start the dev server, send an agent a message in Studio, and confirm the trace shows up in the destination the guide names.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('auth', () => {
    expect(build('auth', 'none', 'Auth0')).toMatchInlineSnapshot(`
      [
        "Add Auth0 to my Mastra project.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Mastra project: a package.json with Mastra dependencies and the file that creates the \`Mastra\` instance (usually src/mastra/index.ts). Read it and the agents, and work out what to change to add Auth0 to the existing code. Make the edits yourself instead of running scaffolding commands. If there's no Mastra project yet, stop and point me to the getting started guide at https://mastra.ai/docs.md.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "4. Register the auth provider under \`server.auth\` on the \`Mastra\` instance, as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Run the guide's verification step: confirm a request to a protected route such as /api/agents without credentials is rejected. Then ask me to send the same request with a valid token myself and tell you whether it succeeds.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('deploy', () => {
    expect(build('deploy', 'none', 'Vercel')).toMatchInlineSnapshot(`
      [
        "Add Vercel to my Mastra project.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Mastra project: a package.json with Mastra dependencies and the file that creates the \`Mastra\` instance (usually src/mastra/index.ts). Read it and the agents, and work out what to change to add Vercel to the existing code. Make the edits yourself instead of running scaffolding commands. If there's no Mastra project yet, stop and point me to the getting started guide at https://mastra.ai/docs.md.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "4. Make the build, deployment, or worker changes the guide describes for Vercel. Don't deploy or create paid infrastructure without asking me first.",
        "5. Verify the setup as the guide's verification section describes. If this needs a running deployment, wait until I confirm it's deployed. Then run the checks in the guide's verification section, for example calling the agents endpoint (and a health route where the guide has one) or running the workflow the guide names, and confirm the expected result.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('channel', () => {
    expect(build('channel', 'none', 'WhatsApp')).toMatchInlineSnapshot(`
      [
        "Add WhatsApp to my Mastra project.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Mastra project: a package.json with Mastra dependencies and the file that creates the \`Mastra\` instance (usually src/mastra/index.ts). Read it and the agents, and work out what to change to add WhatsApp to the existing code. Make the edits yourself instead of running scaffolding commands. If there's no Mastra project yet, stop and point me to the getting started guide at https://mastra.ai/docs.md.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "4. Register the channel adapter or signal source as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Run the guide's test step. Ask me to send the test message or trigger the event it describes, because that happens in the external service, then confirm the agent responds.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('workspace', () => {
    expect(build('workspace', 'none', 'E2B')).toMatchInlineSnapshot(`
      [
        "Add E2B to my Mastra project.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Mastra project: a package.json with Mastra dependencies and the file that creates the \`Mastra\` instance (usually src/mastra/index.ts). Read it and the agents, and work out what to change to add E2B to the existing code. Make the edits yourself instead of running scaffolding commands. If there's no Mastra project yet, stop and point me to the getting started guide at https://mastra.ai/docs.md.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "4. Add E2B to the agent or workspace as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Run the guide's verification step, usually a short script or Studio action that performs one minimal operation, such as running a command in the sandbox, opening a page in the browser, or writing and reading back a test file, and confirm it succeeds.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('tool', () => {
    expect(build('tool', 'none', 'Firecrawl')).toMatchInlineSnapshot(`
      [
        "Add Firecrawl to my Mastra project.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Mastra project: a package.json with Mastra dependencies and the file that creates the \`Mastra\` instance (usually src/mastra/index.ts). Read it and the agents, and work out what to change to add Firecrawl to the existing code. Make the edits yourself instead of running scaffolding commands. If there's no Mastra project yet, stop and point me to the getting started guide at https://mastra.ai/docs.md.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "4. Add the Firecrawl tools to an agent as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Typically: ask the agent in Studio to do something that needs one of the Firecrawl tools and confirm the tool is called.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('connect family with connect only', () => {
    expect(build('connect', 'only', 'Linear')).toMatchInlineSnapshot(`
      [
        "Add Linear to my Mastra project.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Mastra project: a package.json with Mastra dependencies and the file that creates the \`Mastra\` instance (usually src/mastra/index.ts). Read it and the agents, and work out what to change to add Linear to the existing code. Make the edits yourself instead of running scaffolding commands. If there's no Mastra project yet, stop and point me to the getting started guide at https://mastra.ai/docs.md.",
        "2. Set up Mastra Connect: include the packages and environment variables from the guide's Connect section, and from the Connect setup page it links to, in steps 3 and 4. After step 4, ask me to run each \`mastra connect add\` command from that section myself, because it signs in to the Mastra platform and may open a browser or ask for the provider credentials, and wait until I confirm before step 5.",
        "3. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "4. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "5. Give an agent the Linear tools as the guide shows.",
        "6. Ask the agent in Studio to use one of the Linear tools and confirm it's called.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('connect additive (directory family kept)', () => {
    expect(build('auth', 'additive', 'Clerk')).toMatchInlineSnapshot(`
      [
        "Add Clerk to my Mastra project.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Mastra project: a package.json with Mastra dependencies and the file that creates the \`Mastra\` instance (usually src/mastra/index.ts). Read it and the agents, and work out what to change to add Clerk to the existing code. Make the edits yourself instead of running scaffolding commands. If there's no Mastra project yet, stop and point me to the getting started guide at https://mastra.ai/docs.md.",
        "2. This guide also has a Mastra Connect section that adds to its main setup. Recommend it to me: the Mastra platform stores the credentials and refreshes OAuth tokens, so the app keeps no provider secrets and connections can change without code changes. Ask me whether I want it, and wait for my answer. If I do, include the packages and environment variables from the guide's Connect section, and from the Connect setup page it links to, in steps 3 and 4. After step 4, ask me to run each \`mastra connect add\` command from that section myself, because it signs in to the Mastra platform and may open a browser or ask for the provider credentials, and wait until I confirm before step 5.",
        "3. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "4. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "5. Register the auth provider under \`server.auth\` on the \`Mastra\` instance, as the guide shows.",
        "6. Verify the setup as the guide's verification section describes. Run the guide's verification step: confirm a request to a protected route such as /api/agents without credentials is rejected. Then ask me to send the same request with a valid token myself and tell you whether it succeeds.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('new project (agentic-ui)', () => {
    expect(build('agentic-ui', 'none', 'Assistant UI', 'new')).toMatchInlineSnapshot(`
      [
        "Set up Assistant UI with Mastra.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. This guide creates the project it uses. If I already have a Mastra project, ask me whether to add Assistant UI to it, adapting the guide's steps to the existing code, or to create the project the guide describes, and wait for my answer. When creating the project, run the guide's setup commands with the flags it shows.",
        "2. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "3. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "4. Wire the UI to the Mastra agent as the guide shows.",
        "5. Verify the setup as the guide's verification section describes. Typically: run the app and confirm agent responses stream into the UI.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })

  it('connect alternative (directory family kept)', () => {
    expect(build('channel', 'alternative', 'Slack')).toMatchInlineSnapshot(`
      [
        "Add Slack to my Mastra project.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Mastra project: a package.json with Mastra dependencies and the file that creates the \`Mastra\` instance (usually src/mastra/index.ts). Read it and the agents, and work out what to change to add Slack to the existing code. Make the edits yourself instead of running scaffolding commands. If there's no Mastra project yet, stop and point me to the getting started guide at https://mastra.ai/docs.md.",
        "2. This guide offers Mastra Connect and a self-managed setup. Tell me what each one covers, as the guide explains it, and recommend Connect: the Mastra platform stores the credentials and refreshes OAuth tokens, so the app keeps no provider secrets and connections can change without code changes. Ask me which I want and wait for my answer. In the steps below, follow only the guide sections that apply to my choice. For Connect, include the packages and environment variables from the guide's Connect section, and from the Connect setup page it links to, in steps 3 and 4. After step 4, ask me to run each \`mastra connect add\` command from that section myself, because it signs in to the Mastra platform and may open a browser or ask for the provider credentials, and wait until I confirm before step 5.",
        "3. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "4. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. If the project has no model provider key yet, suggest Mastra Gateway: one \`MASTRA_GATEWAY_API_KEY\` calls OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. It only needs one API key from the Mastra platform: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "5. Register the channel adapter or signal source as the guide shows.",
        "6. Verify the setup as the guide's verification section describes. Run the guide's test step. Ask me to send the test message or trigger the event it describes, because that happens in the external service, then confirm the agent responds.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, list the files you changed and tell me how to check the result.",
      ]
    `)
  })
})
