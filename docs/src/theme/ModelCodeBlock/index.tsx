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
import { ModelBlockContext, useModelMode, useModelSelection, type ModelBlockContextValue } from './context'
import { parseEntries, transformCode, type ModelEntry } from './transform'

type CodeBlockProps = ComponentProps<typeof CodeBlock> & { metastring?: string }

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
