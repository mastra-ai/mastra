import { describe, expect, it } from 'vitest'
import { getMastraGatewayId, getRouterId } from '../../plugins/remark-model-tokens/models'
import { parseEntries, transformCode } from './transform'

const router = (slot: string) => getRouterId(slot)!
const gateway = (slot: string) => getMastraGatewayId(slot)!

describe('parseEntries', () => {
  it('reads slots from the models annotation next to other metastring parts', () => {
    expect(parseEntries('title="a.ts" models=router:OPENAI_MODEL,mastraGateway:ANTHROPIC_MODEL_SONNET {3}')).toEqual([
      { family: 'router', slot: 'OPENAI_MODEL' },
      { family: 'mastraGateway', slot: 'ANTHROPIC_MODEL_SONNET' },
    ])
  })

  it('drops duplicates, unknown families, and malformed items', () => {
    expect(parseEntries('models=router:OPENAI_MODEL,router:OPENAI_MODEL,gatewayApi:X,broken,router:')).toEqual([
      { family: 'router', slot: 'OPENAI_MODEL' },
    ])
  })

  it('returns no entries without an annotation', () => {
    expect(parseEntries(undefined)).toEqual([])
    expect(parseEntries('title="a.ts"')).toEqual([])
  })
})

describe('transformCode', () => {
  const single = [{ family: 'router' as const, slot: 'ANTHROPIC_MODEL_SONNET' }]
  const code = `model: '${router('ANTHROPIC_MODEL_SONNET')}'`

  it('leaves code untouched before the mode hydrates', () => {
    expect(transformCode(code, single, null, 'ANTHROPIC_MODEL_SONNET')).toBe(code)
  })

  it('switches a single slot to its Gateway ID, which can differ from the router ID', () => {
    const result = transformCode(code, single, 'gateway', 'ANTHROPIC_MODEL_SONNET')

    expect(result).toBe(`model: '${gateway('ANTHROPIC_MODEL_SONNET')}'`)
    expect(gateway('ANTHROPIC_MODEL_SONNET')).not.toBe(`mastra/${router('ANTHROPIC_MODEL_SONNET')}`)
  })

  it('swaps a single slot to the selected model in either mode', () => {
    expect(transformCode(code, single, 'provider', 'OPENAI_MODEL')).toBe(`model: '${router('OPENAI_MODEL')}'`)
    expect(transformCode(code, single, 'gateway', 'OPENAI_MODEL')).toBe(`model: '${gateway('OPENAI_MODEL')}'`)
  })

  it('round-trips back to the original code', () => {
    const switched = transformCode(code, single, 'gateway', 'OPENAI_MODEL')
    expect(switched).not.toBe(code)
    expect(transformCode(code, single, 'provider', 'ANTHROPIC_MODEL_SONNET')).toBe(code)
  })

  it('converts a block written with Gateway IDs to provider IDs', () => {
    const entries = [{ family: 'mastraGateway' as const, slot: 'OPENAI_MODEL' }]
    const written = `model: '${gateway('OPENAI_MODEL')}'`

    expect(transformCode(written, entries, 'provider', 'OPENAI_MODEL')).toBe(`model: '${router('OPENAI_MODEL')}'`)
  })

  it('maps each slot of a multi-slot block independently and ignores the picker selection', () => {
    const entries = [
      { family: 'router' as const, slot: 'OPENAI_MODEL' },
      { family: 'router' as const, slot: 'OPENAI_MODEL_LUNA' },
    ]
    const written = `model: '${router('OPENAI_MODEL')}'\njudge: '${router('OPENAI_MODEL_LUNA')}'`

    expect(transformCode(written, entries, 'gateway', 'ANTHROPIC_MODEL_SONNET')).toBe(
      `model: '${gateway('OPENAI_MODEL')}'\njudge: '${gateway('OPENAI_MODEL_LUNA')}'`,
    )
  })

  it('matches a longer ID before a shorter one it contains', () => {
    const entries = [
      { family: 'router' as const, slot: 'ZAI_MODEL_GLM_53' },
      { family: 'router' as const, slot: 'ZAI_MODEL_GLM_53_FLASH' },
    ]
    expect(router('ZAI_MODEL_GLM_53_FLASH').startsWith(router('ZAI_MODEL_GLM_53'))).toBe(true)

    const written = `a: '${router('ZAI_MODEL_GLM_53')}'\nb: '${router('ZAI_MODEL_GLM_53_FLASH')}'`

    expect(transformCode(written, entries, 'gateway', 'ZAI_MODEL_GLM_53')).toBe(
      `a: '${gateway('ZAI_MODEL_GLM_53')}'\nb: '${gateway('ZAI_MODEL_GLM_53_FLASH')}'`,
    )
  })
})
