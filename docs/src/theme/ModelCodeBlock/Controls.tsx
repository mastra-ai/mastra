import React, { type ReactNode } from 'react'
import * as SelectPrimitive from '@radix-ui/react-select'
import { CheckIcon, ChevronDownIcon, KeyRoundIcon } from 'lucide-react'
import { MODEL_PROVIDERS, type ModelChoice, type ModelProvider } from '@site/src/plugins/remark-model-tokens/models'
import { cn } from '@site/src/lib/utils'
import { useModelBlock, type ModelMode } from './context'
import ProviderIcon from './Icon'
import styles from './Controls.module.css'

function ModeButton({
  mode,
  currentMode,
  onSelect,
  label,
  children,
}: {
  mode: ModelMode
  currentMode: ModelMode | null
  onSelect: (mode: ModelMode) => void
  label: string
  children: ReactNode
}) {
  const active = mode === currentMode

  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={label}
      title={label}
      onClick={() => onSelect(mode)}
      className={cn(
        'flex size-6 cursor-pointer items-center justify-center rounded-[5px] transition-[background-color,color,transform] duration-100 active:scale-[0.97]',
        active
          ? 'bg-(--ifm-background-color) text-(--mastra-text-primary) shadow-sm dark:bg-white/[0.12]'
          : 'text-(--mastra-text-tertiary) hover:bg-(--mastra-surface-2) hover:text-(--mastra-text-secondary)',
        'focus-visible:ring-2 focus-visible:ring-(--mastra-green-accent-2)/30 focus-visible:outline-hidden',
      )}
    >
      {children}
    </button>
  )
}

function ChoiceItem({ choice }: { choice: ModelChoice }) {
  return (
    <SelectPrimitive.Item
      value={choice.slot}
      className="relative flex cursor-pointer items-center gap-2 rounded-[4px] py-1.5 pr-7 pl-2 text-xs outline-hidden select-none data-highlighted:bg-(--mastra-surface-3) data-highlighted:text-(--mastra-text-primary) data-[state=checked]:font-medium"
    >
      <ProviderIcon provider={choice.provider} size={14} />
      <SelectPrimitive.ItemText>{choice.label}</SelectPrimitive.ItemText>
      <span className="absolute right-2 flex size-3.5 items-center justify-center">
        <SelectPrimitive.ItemIndicator>
          <CheckIcon className="size-3.5 text-(--mastra-green-accent-2)" />
        </SelectPrimitive.ItemIndicator>
      </span>
    </SelectPrimitive.Item>
  )
}

function ModelPicker() {
  const block = useModelBlock()
  if (!block || block.choices.length < 2) return null

  const selected = block.choices.find(choice => choice.slot === block.selectedSlot)

  const groups = new Map<ModelProvider, ModelChoice[]>()
  for (const choice of block.choices) {
    const group = groups.get(choice.provider) ?? []
    group.push(choice)
    groups.set(choice.provider, group)
  }

  return (
    <SelectPrimitive.Root value={block.selectedSlot} onValueChange={block.selectSlot}>
      <SelectPrimitive.Trigger
        aria-label={selected ? `Choose model, currently ${selected.label}` : 'Choose model'}
        className={cn(
          'group flex h-7 w-44 min-w-0 cursor-pointer items-center justify-between gap-2 rounded-md border-[0.5px] border-(--border) bg-(--ifm-background-color) px-2 text-xs dark:bg-(--mastra-surface-1)',
          'text-(--mastra-text-secondary) outline-hidden transition-[background-color,color,transform] duration-100',
          'hover:bg-(--mastra-surface-2) hover:text-(--mastra-text-primary) active:scale-[0.99]',
          'focus-visible:ring-2 focus-visible:ring-(--mastra-green-accent-2)/30',
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {selected ? <ProviderIcon provider={selected.provider} size={14} /> : null}
          <span className="truncate">
            <SelectPrimitive.Value placeholder="Choose model">{selected?.label}</SelectPrimitive.Value>
          </span>
        </span>
        <SelectPrimitive.Icon>
          <ChevronDownIcon className="size-3 shrink-0 opacity-60 transition-transform duration-100 group-data-[state=open]:rotate-180" />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          position="popper"
          align="end"
          side="bottom"
          sideOffset={6}
          collisionPadding={8}
          className="z-200 max-h-80 w-52 max-w-[calc(100vw-1rem)] overflow-hidden rounded-lg border-[0.5px] border-(--border) bg-(--ifm-background-color) p-1 shadow-lg"
        >
          <SelectPrimitive.Viewport className={`max-h-72 overflow-y-auto ${styles.viewport}`}>
            {[...groups].map(([provider, choices]) => (
              <SelectPrimitive.Group key={provider}>
                <SelectPrimitive.Label className="px-2 pt-2 pb-1 text-[10px] font-semibold tracking-wide text-(--mastra-text-tertiary)">
                  {MODEL_PROVIDERS[provider].label}
                </SelectPrimitive.Label>
                {choices.map(choice => (
                  <ChoiceItem key={choice.slot} choice={choice} />
                ))}
              </SelectPrimitive.Group>
            ))}
          </SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  )
}

export default function ModelBlockControls(): ReactNode {
  const block = useModelBlock()
  if (!block) return null

  return (
    <div className="flex max-w-full shrink-0 items-center gap-1.5" data-model-code-controls="">
      <div
        role="group"
        aria-label="Model access"
        className="flex h-7 shrink-0 items-center gap-0.5 rounded-md border-[0.5px] border-(--border) bg-(--mastra-surface-3) p-px dark:bg-(--mastra-surface-1)"
      >
        <ModeButton mode="gateway" currentMode={block.mode} onSelect={block.setMode} label="Use Mastra Gateway">
          <ProviderIcon provider="mastra" size={14} />
        </ModeButton>
        <ModeButton mode="provider" currentMode={block.mode} onSelect={block.setMode} label="Use a provider key">
          <KeyRoundIcon className="size-3.5" strokeWidth={1.75} />
        </ModeButton>
      </div>
      <ModelPicker />
    </div>
  )
}
