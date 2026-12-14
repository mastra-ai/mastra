import React, { useMemo, type ComponentProps, type ReactNode } from 'react'
import CodeBlock from '@theme/CodeBlock'
import {
  MODEL_CHOICES,
  getMastraGatewayId,
  getModelKind,
  getModelLabel,
  getModelProvider,
  getRouterId,
  type ModelChoice,
  type ModelKind,
} from '@site/src/plugins/remark-model-tokens/models'
import {
  ModelBlockContext,
  useModelMode,
  useModelSelection,
  type ModelBlockContextValue,
  type ModelEntry,
  type ModelMode,
} from './context'
type CodeBlockProps = ComponentProps<typeof CodeBlock> & { metastring?: string }

function parseEntries(metastring: string | undefined): ModelEntry[] {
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
function transformCode(code: string, entries: ModelEntry[], mode: ModelMode | null, selectedSlot: string): string {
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

function uniqueChoices(slot: string): ModelChoice[] {
  const kind = getModelKind(slot)
  const curated = MODEL_CHOICES.filter(choice => !kind || choice.kind === kind)

  if (curated.some(choice => choice.slot === slot)) return curated

  const provider = getModelProvider(slot)
  if (!provider) return curated

  return [
    ...curated,
    {
      slot,
      label: getModelLabel(slot) ?? slot,
      provider,
      kind: (kind ?? 'chat') as ModelKind,
    },
  ]
}

function useBlockConfig(entries: ModelEntry[]): ModelBlockContextValue | null {
  const [mode, setMode] = useModelMode()
  const slots = useMemo(() => [...new Set(entries.map(entry => entry.slot))], [entries])
  const [sharedSlot, setSharedSlot] = useModelSelection(slots[0] ?? '')

  // The switch needs both ID families and one provider; the picker needs one slot.
  const slot = slots[0]
  const originalProvider = getModelProvider(slot)
  const kind = getModelKind(slot)
  const switchable =
    originalProvider !== undefined &&
    slots.every(
      candidate =>
        getModelProvider(candidate) === originalProvider &&
        getModelKind(candidate) === kind &&
        getRouterId(candidate) &&
        getMastraGatewayId(candidate),
    )

  if (!switchable) return null

  const choices = slots.length === 1 ? uniqueChoices(slot) : []
  const selectedSlot = sharedSlot && choices.some(choice => choice.slot === sharedSlot) ? sharedSlot : slot

  return {
    mode,
    setMode,
    choices,
    selectedSlot,
    selectSlot: setSharedSlot,
  }
}

export default function ModelCodeBlock({ metastring, ...props }: CodeBlockProps): ReactNode {
  const entries = useMemo(() => parseEntries(metastring), [metastring])
  const config = useBlockConfig(entries)
  const code = typeof props.children === 'string' ? props.children : ''

  const transformed = useMemo(
    () => (config ? transformCode(code, entries, config.mode, config.selectedSlot) : code),
    [code, config, entries],
  )

  return (
    <ModelBlockContext.Provider value={config}>
      <CodeBlock {...props} metastring={metastring}>
        {transformed}
      </CodeBlock>
    </ModelBlockContext.Provider>
  )
}
