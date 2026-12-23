import { getMastraGatewayId, getRouterId } from '../../plugins/remark-model-tokens/models'

export type ModelMode = 'gateway' | 'provider'

export type ModelEntry = {
  family: 'router' | 'mastraGateway'
  slot: string
}

/** Reads the `models=<family>:<slot>[,...]` annotation the remark plugin adds to a fence. */
export function parseEntries(metastring: string | undefined): ModelEntry[] {
  const match = metastring?.match(/(?:^|\s)models=(\S+)/)
  if (!match) return []

  const entries: ModelEntry[] = []
  const seen = new Set<string>()

  for (const item of match[1].split(',')) {
    const separator = item.indexOf(':')
    if (separator === -1) continue

    const family = item.slice(0, separator)
    const slot = item.slice(separator + 1)
    if ((family !== 'router' && family !== 'mastraGateway') || !slot) continue

    const key = `${family}:${slot}`
    if (!seen.has(key)) {
      seen.add(key)
      entries.push({ family, slot })
    }
  }

  return entries
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function targetId(slot: string, mode: ModelMode): string | undefined {
  return mode === 'gateway' ? getMastraGatewayId(slot) : getRouterId(slot)
}

function sourceId(entry: ModelEntry): string | undefined {
  return entry.family === 'router' ? getRouterId(entry.slot) : getMastraGatewayId(entry.slot)
}

/**
 * Rewrites every annotated model ID from the code block's written form into the
 * selected form. Always starts from the original code so toggling is lossless.
 */
export function transformCode(
  code: string,
  entries: ModelEntry[],
  mode: ModelMode | null,
  selectedSlot: string,
): string {
  if (!mode) return code

  const singleSlot = new Set(entries.map(entry => entry.slot)).size === 1
  const replacements = new Map<string, string>()

  for (const entry of entries) {
    const from = sourceId(entry)
    if (!from) continue
    const targetSlot = singleSlot ? selectedSlot : entry.slot
    const to = targetId(targetSlot, mode) ?? from
    // Keep no-op pairs so a longer ID is matched before its shorter suffix.
    replacements.set(from, to)
  }

  if (replacements.size === 0) return code

  const pattern = new RegExp(
    [...replacements.keys()]
      .sort((a, b) => b.length - a.length)
      .map(escapeRegExp)
      .join('|'),
    'g',
  )

  return code.replace(pattern, match => replacements.get(match) ?? match)
}
