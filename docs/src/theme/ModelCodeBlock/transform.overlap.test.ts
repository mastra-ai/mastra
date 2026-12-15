import { describe, expect, it, vi } from 'vitest'

// The real registry has no pair where rewriting a shorter ID inside a longer one
// produces a wrong result, so use one where it would.
vi.mock('../../plugins/remark-model-tokens/models', () => {
  const slots: Record<string, { router: string; gateway: string }> = {
    SHORT: { router: 'acme/model', gateway: 'mastra/acme/model-v2' },
    LONG: { router: 'acme/model-fast', gateway: 'mastra/acme/model-fast' },
  }
  return {
    getRouterId: (slot: string) => slots[slot]?.router,
    getMastraGatewayId: (slot: string) => slots[slot]?.gateway,
  }
})

const { transformCode } = await import('./transform')

describe('transformCode with overlapping IDs', () => {
  it('rewrites the longer ID as a whole instead of the shorter ID inside it', () => {
    const entries = [
      { family: 'router' as const, slot: 'SHORT' },
      { family: 'router' as const, slot: 'LONG' },
    ]
    const code = "a: 'acme/model'\nb: 'acme/model-fast'"

    expect(transformCode(code, entries, 'gateway', 'SHORT')).toBe(
      "a: 'mastra/acme/model-v2'\nb: 'mastra/acme/model-fast'",
    )
  })
})
