import { describe, expect, it } from 'vitest'
import type { Root } from 'mdast'
import remarkModelTokens from './index'
import { getMastraGatewayId, getRouterId } from './models'

function codeNode(value: string, meta: string | null = null) {
  const tree = { type: 'root', children: [{ type: 'code', lang: 'ts', meta, value }] } as Root
  return { tree, node: tree.children[0] as { meta?: string | null; value: string } }
}

function run(tree: Root, path = '/repo/docs/src/content/en/docs/agents/overview.mdx') {
  remarkModelTokens()(tree, { path })
}

describe('remarkModelTokens', () => {
  it('replaces a router token and annotates the fence while keeping its title', () => {
    const { tree, node } = codeNode("model: '__ROUTER_OPENAI_MODEL__'", 'title="agent.ts" {2}')
    run(tree)

    expect(node.value).toBe(`model: '${getRouterId('OPENAI_MODEL')}'`)
    expect(node.meta).toBe('title="agent.ts" {2} models=router:OPENAI_MODEL')
  })

  it('annotates every distinct slot and family in a multi-model block', () => {
    const { tree, node } = codeNode(
      "model: '__ROUTER_OPENAI_MODEL__'\njudge: '__MASTRA_GATEWAY_ANTHROPIC_MODEL_SONNET__'\nother: '__ROUTER_OPENAI_MODEL__'",
    )
    run(tree)

    expect(node.meta).toBe('models=router:OPENAI_MODEL,mastraGateway:ANTHROPIC_MODEL_SONNET')
  })

  it('does not annotate Gateway API or AI SDK tokens', () => {
    const { tree, node } = codeNode("'__GATEWAY_API_OPENAI_MODEL__' '__AI_SDK_OPENAI_MODEL__'")
    run(tree)

    expect(node.value).not.toContain('__')
    expect(node.meta).toBeNull()
  })

  it('strips the no-model-switch flag and skips annotation', () => {
    const { tree, node } = codeNode("model: '__ROUTER_OPENAI_MODEL__'", 'no-model-switch title="browser.ts"')
    run(tree)

    expect(node.value).toBe(`model: '${getRouterId('OPENAI_MODEL')}'`)
    expect(node.meta).toBe('title="browser.ts"')
  })

  it('skips annotation on Gateway docs pages but still replaces tokens', () => {
    const { tree, node } = codeNode("model: '__MASTRA_GATEWAY_OPENAI_MODEL__'")
    run(tree, '/repo/docs/src/content/en/docs/mastra-platform/gateway/quickstart.mdx')

    expect(node.value).toBe(`model: '${getMastraGatewayId('OPENAI_MODEL')}'`)
    expect(node.meta).toBeNull()
  })
})
