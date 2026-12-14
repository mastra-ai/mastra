import { createContext, useContext, useEffect, useSyncExternalStore } from 'react'
import type { ModelChoice } from '@site/src/plugins/remark-model-tokens/models'

export type ModelMode = 'gateway' | 'provider'

export type ModelEntry = {
  family: 'router' | 'mastraGateway'
  slot: string
}

export type ModelBlockContextValue = {
  mode: ModelMode | null
  setMode: (mode: ModelMode) => void
  choices: ModelChoice[]
  selectedSlot: string
  selectSlot: (slot: string) => void
}

const STORAGE_KEY = 'mastra-docs-model-mode'
const DEFAULT_MODE: ModelMode | null = null

let currentMode: ModelMode | null = DEFAULT_MODE
let hydrated = false
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

function updateMode(next: ModelMode, persist: boolean) {
  currentMode = next
  if (persist) {
    try {
      window.localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // Storage can be unavailable in private or embedded contexts.
    }
  }
  emit()
}

function hydrateMode() {
  if (hydrated) return
  hydrated = true

  let stored: string | null = null
  try {
    stored = window.localStorage.getItem(STORAGE_KEY)
  } catch {
    // Keep the default when storage is unavailable.
  }

  updateMode(stored === 'provider' ? 'provider' : 'gateway', false)
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useModelMode(): [ModelMode | null, (mode: ModelMode) => void] {
  const mode = useSyncExternalStore(
    subscribe,
    () => currentMode,
    () => DEFAULT_MODE,
  )

  useEffect(() => {
    hydrateMode()
  }, [])

  return [mode, next => updateMode(next, true)]
}

let currentSelection: Record<string, string> = {}
const selectionListeners = new Set<() => void>()

function emitSelection() {
  for (const listener of selectionListeners) listener()
}

function updateSelection(slot: string, selected: string) {
  currentSelection = { ...currentSelection, [slot]: selected }
  emitSelection()
}

function subscribeSelection(listener: () => void) {
  selectionListeners.add(listener)
  return () => selectionListeners.delete(listener)
}

/**
 * Shares a chosen model only with blocks written with the same token slot, so
 * examples pinned to a different model keep their intended model. The choice is
 * kept in memory for the current page session and resets on a full reload.
 */
export function useModelSelection(slot: string): [string | null, (selected: string) => void] {
  const selected = useSyncExternalStore(
    subscribeSelection,
    () => currentSelection[slot] ?? null,
    () => null,
  )

  return [selected, next => updateSelection(slot, next)]
}

export const ModelBlockContext = createContext<ModelBlockContextValue | null>(null)

export function useModelBlock(): ModelBlockContextValue | null {
  return useContext(ModelBlockContext)
}
