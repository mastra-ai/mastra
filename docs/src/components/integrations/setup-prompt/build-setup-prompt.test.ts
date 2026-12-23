import { describe, expect, it } from 'vitest'
import { buildSetupPrompt } from './build-setup-prompt'
import type { ConnectMode, Family, ProjectMode } from './families'

const MD_URL = 'https://mastra.ai/integrations/vectors/pinecone.md'

const ALL_FAMILIES: Family[] = [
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

  it('numbers steps 1-6 without a Connect step', () => {
    expect(stepNumbers(build('storage'))).toEqual([1, 2, 3, 4, 5, 6])
  })

  it.each<ConnectMode>(['additive', 'alternative', 'only'])(
    'numbers steps 1-7 with the Connect step as 2 (%s)',
    mode => {
      const paragraphs = build(mode === 'only' ? 'connect' : 'deploy', mode)
      expect(stepNumbers(paragraphs)).toEqual([1, 2, 3, 4, 5, 6, 7])
      const connectStep = paragraphs.find(paragraph => paragraph.startsWith('2. '))
      expect(connectStep).toContain('mastra connect add')
    },
  )

  it.each<ConnectMode>(['additive', 'alternative', 'only'])(
    'points the Connect step at the install, environment, and register steps (%s)',
    mode => {
      const family: Family = mode === 'only' ? 'connect' : 'deploy'
      const paragraphs = build(family, mode)
      const step = (n: string) => paragraphs.find(paragraph => paragraph.startsWith(`${n}. `)) ?? ''
      const match = /in steps (\d+) and (\d+)\. After step (\d+),.*before step (\d+)\./.exec(step('2'))
      expect(match).not.toBeNull()
      const [, install, env, afterEnv, register] = match ?? []
      expect(step(install)).toMatch(/\. Install the packages/)
      expect(step(env)).toMatch(/\. List the environment variables/)
      expect(afterEnv).toBe(env)
      expect(Number(register)).toBe(stepNumbers(paragraphs).length - 1)
      expect(stepNumbers(paragraphs).at(-1)).toBe(Number(register) + 1)
      expect(step(String(Number(register) + 1))).toMatch(/\. (Verify the setup|Ask the agent)/)
    },
  )

  it('targets an existing project, keeps credentials out of the chat, and recommends Gateway and Connect', () => {
    for (const family of ALL_FAMILIES) {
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
        expect(text).toContain('Never replace a whole file with one the guide shows in full')
        expect(text).toContain('ask me before changing one')
        expect(text).toContain('tell me exactly what to run or trigger and what result to expect')
        expect(text).toContain('dist/docs/SKILL.md')
        expect(text).toContain("Don't ask me about anything I've already told you")
        const paragraphs = text.split('\n')
        const planIndex = paragraphs.findIndex(p => /^\d+\. Before changing anything, tell me your plan/.test(p))
        const installIndex = paragraphs.findIndex(p => /^\d+\. Install the packages/.test(p))
        expect(planIndex).toBeGreaterThan(-1)
        expect(installIndex).toBe(planIndex + 1)
        expect(paragraphs.at(-1)).toMatch(
          /files changed; packages installed; environment variables I still need to add; commands I need to run myself; and the verification result \(passed, failed, or not run, with the reason\)/,
        )
      }
    }
  })

  it('lets guides that create their own project create it, without the getting started link', () => {
    const paragraphs = build('agentic-ui', 'none', 'Assistant UI', 'new')
    expect(paragraphs[0]).toBe('Set up Assistant UI with Mastra.')
    expect(paragraphs.find(p => p.startsWith('1. '))).toMatch(/^1\. This guide creates the project it uses\./)
    expect(stepNumbers(build('deploy', 'additive', 'Render', 'new'))).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  it('frames framework pages as adding Mastra to the app, not stopping without a Mastra project', () => {
    const paragraphs = build('framework', 'none', 'Next.js')
    expect(paragraphs[0]).toBe('Add Mastra to my Next.js app.')
    expect(paragraphs.join('\n')).not.toContain('stop and point me')
  })

  it('never contains integration install commands, @mastra package names, or provider IDs after connect add', () => {
    for (const family of ALL_FAMILIES) {
      for (const mode of ['none', 'additive', 'alternative', 'only'] as const) {
        const text = build(family, mode).join('\n')
        expect(text).not.toMatch(/npm install|pnpm add|yarn add|@mastra\//)
        expect(text).not.toMatch(/connect add [a-z]/)
      }
    }
  })

  it('produces the full prompt for a framework page', () => {
    expect(build('framework', 'none', 'Next.js')).toMatchInlineSnapshot(`
      [
        "Add Mastra to my Next.js app.",
        "Read this guide first and follow it: https://mastra.ai/integrations/vectors/pinecone.md",
        "Installed Mastra packages often include more docs for coding agents in the package's dist/docs folder, starting with dist/docs/SKILL.md.",
        "Don't ask me about anything I've already told you in this conversation, and treat choices I've made as decided. If a command would prompt for input, open a browser sign-in, or print a secret such as an access token, ask me to run it myself.",
        "1. Find the Next.js app and check whether it already uses Mastra: a package.json with Mastra dependencies and a file that creates the \`Mastra\` instance (usually src/mastra/index.ts). If it doesn't, add Mastra to the app yourself by making the changes the guide's setup steps produce, instead of running scaffolding commands. Add to the existing \`Mastra\` instance, agents, and config files, and keep what they already contain. Never replace a whole file with one the guide shows in full. The getting started guide at https://mastra.ai/docs.md shows what a Mastra project contains.",
        "2. Before changing anything, tell me your plan in a few lines: the project you will change, the option you chose where the guide offers more than one, the packages you will install, the environment variables needed, and the files you will edit. Wait for my OK.",
        "3. Install the packages the guide lists with the project's package manager, skipping any that are already installed.",
        "4. List the environment variables the guide needs that aren't set in .env yet, and ask me to add them to .env myself. Don't ask me to paste credentials into the chat, and never invent values. Wait until I confirm before continuing. Keep the models the project already uses, and ask me before changing one. If the project has no model provider key yet, suggest Mastra Gateway: a single \`MASTRA_GATEWAY_API_KEY\` from the Mastra platform reaches OpenAI, Anthropic, Google, and other providers through \`mastra/<provider>/<model>\` model IDs. Setup takes a few minutes: https://mastra.ai/docs/mastra-platform/gateway/quickstart.md",
        "5. Connect Mastra to the app as the guide shows.",
        "6. Verify the setup as the guide's verification section describes. Typically: run the app's dev server and send a message to the agent through the route or UI the guide creates. If a check needs something you can't do yourself, such as my credentials, a deployment, or an external event, tell me exactly what to run or trigger and what result to expect.",
        "Only make the changes the guide describes, adapted to the existing code. When you're done, end with this summary: files changed; packages installed; environment variables I still need to add; commands I need to run myself; and the verification result (passed, failed, or not run, with the reason).",
      ]
    `)
  })
})
