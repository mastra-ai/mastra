/**
 * Model selector component for switching between available models.
 * Uses pi-tui overlay pattern with search and fuzzy filtering.
 */

import { Box, fuzzyFilter, getKeybindings, Input, Spacer, Text } from '@earendil-works/pi-tui';
import type { Focusable, TUI } from '@earendil-works/pi-tui';
import { parseCodexModelSelection } from '@mastra/code-sdk/providers/model-ids';
import chalk from 'chalk';
import { theme } from '../theme.js';
import { PickerList } from './picker-list.js';

// =============================================================================
// Types
// =============================================================================

export interface ModelItem {
  /** Full model ID (e.g., "anthropic/claude-sonnet-4") */
  id: string;
  /** Provider name (e.g., "anthropic") */
  provider: string;
  /** Model name without provider (e.g., "claude-sonnet-4") */
  modelName: string;
  /** Whether the API key for this provider is available */
  hasApiKey: boolean;
  /** Environment variable name for the API key (e.g., "ANTHROPIC_API_KEY") */
  apiKeyEnvVar?: string;
  /** Number of times this model has been selected (for ranking) */
  useCount?: number;
  /** Optional label shown instead of the model ID */
  displayName?: string;
}

export interface ModelSelectorOptions {
  /** TUI instance for rendering */
  tui: TUI;
  /** List of available models */
  models: ModelItem[];
  /** Currently selected model ID */
  currentModelId?: string;
  /** Optional title for the selector */
  title?: string;
  /** Optional hex color for the title background (e.g. mode color) */
  titleColor?: string;
  /** Callback when a model is selected */
  onSelect: (model: ModelItem) => void;
  /** Callback when selection is cancelled */
  onCancel: () => void;
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * Build a synthetic "Use: <id>" ModelItem for an arbitrary model id typed by
 * the user. The provider prefix is parsed from the id; key metadata is
 * derived from any sibling model that already lives under the same provider
 * so the API-key prompt still fires for known providers without a key.
 *
 * If no sibling is found (truly novel provider), we default `hasApiKey: false`
 * so the user is still prompted for a key by provider name.
 */
export function makeCustomModelItem(id: string, models: ModelItem[]): ModelItem {
  const parts = id.split('/');
  const provider = parts.length > 1 ? parts[0]! : 'custom';
  const modelName = parts.length > 1 ? parts.slice(1).join('/') : id;
  const sibling = models.find(m => m.provider === provider);
  return {
    id,
    provider,
    modelName,
    hasApiKey: sibling?.hasApiKey ?? false,
    apiKeyEnvVar: sibling?.apiKeyEnvVar,
  };
}

const MASTRACODE_GATEWAY_PREFIX = 'mastracode/';
const TIER_SUFFIXES = [':fast', ':ultrafast'];

/**
 * The shared catalog namespaces the MastraCode gateway's providers (the user's
 * custom providers) as `mastracode/<provider>/<model>`, but Mastra Code
 * resolves and saves them as `<provider>/<model>`. Show and
 * select them under that canonical id so typed ids match catalog rows and the
 * saved id resolves. When a canonical id is listed twice, keep the authenticated
 * entry.
 */
export function toCanonicalModelItems(models: ModelItem[]): ModelItem[] {
  const byId = new Map<string, ModelItem>();
  for (const model of models) {
    const canonical = model.provider.startsWith(MASTRACODE_GATEWAY_PREFIX)
      ? {
          ...model,
          id: model.id.slice(MASTRACODE_GATEWAY_PREFIX.length),
          provider: model.provider.slice(MASTRACODE_GATEWAY_PREFIX.length),
        }
      : model;
    const existing = byId.get(canonical.id);
    if (!existing || (!existing.hasApiKey && canonical.hasApiKey)) byId.set(canonical.id, canonical);
  }
  return [...byId.values()];
}

// =============================================================================
// ModelSelectorComponent
// =============================================================================

export class ModelSelectorComponent extends Box implements Focusable {
  private searchInput!: Input;
  private list!: PickerList<ModelItem | null>;
  private allModels: ModelItem[];
  private filteredModels: ModelItem[];
  private selectedIndex = 0;
  private currentModelId?: string;
  private onSelectCallback: (model: ModelItem) => void;
  private onCancelCallback: () => void;
  private tui: TUI;
  private title: string;
  private titleColor?: string;

  // Focusable implementation
  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }

  constructor(options: ModelSelectorOptions) {
    // Box with padding and background
    super(4, 2, text => theme.bg('overlayBg', text));

    this.tui = options.tui;
    this.title = options.title ?? 'Select Model';
    this.titleColor = options.titleColor;
    const models = toCanonicalModelItems(options.models);
    // A Fast selection marks its own row when the picker offers one, else its standard model's row.
    this.currentModelId =
      options.currentModelId && !models.some(model => model.id === options.currentModelId)
        ? parseCodexModelSelection(options.currentModelId).modelId
        : options.currentModelId;
    this.allModels = this.sortModels(models, this.currentModelId);
    this.onSelectCallback = options.onSelect;
    this.onCancelCallback = options.onCancel;
    this.filteredModels = this.allModels;

    // Build UI
    this.buildUI();
  }

  private buildUI(): void {
    // Title — optionally with a mode-colored background
    const titleText = this.titleColor
      ? chalk.bgHex(this.titleColor).white.bold(` ${this.title} `)
      : theme.bold(theme.fg('accent', this.title));
    this.addChild(new Text(titleText, 0, 0));
    this.addChild(new Spacer(1));

    // Hint
    this.addChild(new Text(theme.fg('muted', 'Type to search • ↑↓ navigate • Enter select • Esc cancel'), 0, 0));
    this.addChild(new Spacer(1));

    // Search input (Input has built-in "> " prompt)
    this.searchInput = new Input();
    this.searchInput.onSubmit = () => {
      if (this.hasCustomItem && this.selectedIndex === 0) {
        const query = this.searchInput.getValue().trim();
        if (query) this.handleSelect(this.makeCustomModelItem(query));
      } else {
        const modelIndex = this.hasCustomItem ? this.selectedIndex - 1 : this.selectedIndex;
        const selected = this.filteredModels[modelIndex];
        if (selected) this.handleSelect(selected);
      }
    };
    this.addChild(this.searchInput);
    this.addChild(new Spacer(1));

    this.list = new PickerList<ModelItem | null>({
      maxVisible: 12,
      renderItem: (item, selected) => [this.renderRow(item, selected)],
      onActivate: index => this.confirmIndex(index),
      emptyText: () => 'No matching models',
    });
    this.addChild(this.list);

    // Initial render
    this.updateList();
  }

  private sortModels(models: ModelItem[], currentModelId?: string): ModelItem[] {
    const sorted = [...models];

    // Sort: current first, then API key available, then by use count (desc), then alphabetical
    sorted.sort((a, b) => {
      // Current model always first
      const aIsCurrent = a.id === currentModelId;
      const bIsCurrent = b.id === currentModelId;
      if (aIsCurrent && !bIsCurrent) return -1;
      if (!aIsCurrent && bIsCurrent) return 1;

      // Models with API keys come before those without
      if (a.hasApiKey && !b.hasApiKey) return -1;
      if (!a.hasApiKey && b.hasApiKey) return 1;

      // Then by use count (higher = first)
      const aCount = a.useCount ?? 0;
      const bCount = b.useCount ?? 0;
      if (aCount !== bCount) return bCount - aCount;

      // Then by provider
      const providerCompare = a.provider.localeCompare(b.provider);
      if (providerCompare !== 0) return providerCompare;

      // Then by model name
      return a.modelName.localeCompare(b.modelName);
    });

    return this.keepFastEntriesNextToStandard(sorted, currentModelId);
  }

  /**
   * Puts each Codex Fast and Ultrafast entry directly under its standard model, Fast first. A tier entry that is the
   * current model stays first, with its standard model and the other tiers right below it. `:fast` and `:ultrafast` on any
   * other provider are part of the model name and stay put.
   */
  private keepFastEntriesNextToStandard(sorted: ModelItem[], currentModelId?: string): ModelItem[] {
    const byId = new Map(sorted.map(model => [model.id, model]));
    const isTierEntry = (model: ModelItem | undefined) =>
      model !== undefined && parseCodexModelSelection(model.id).codexServiceTier !== undefined;
    const standardOf = (model: ModelItem) =>
      isTierEntry(model) ? byId.get(parseCodexModelSelection(model.id).modelId) : undefined;
    const placed = new Set<string>();
    const result: ModelItem[] = [];
    for (const model of sorted) {
      if (placed.has(model.id)) continue;
      const standard = standardOf(model);
      if (standard && model.id !== currentModelId) continue;
      result.push(model);
      placed.add(model.id);
      const group = standard ?? model;
      const members = [standard, ...TIER_SUFFIXES.map(suffix => byId.get(`${group.id}${suffix}`))];
      for (const member of members) {
        if (!member || placed.has(member.id) || (member !== standard && !isTierEntry(member))) continue;
        result.push(member);
        placed.add(member.id);
      }
    }
    return result;
  }

  /** Whether the custom "Use: ..." item is showing at the top */
  private hasCustomItem = false;

  private filterModels(query: string): void {
    // Apply fuzzy filter if there's a query, otherwise show all
    // Sorting already puts models with API keys first
    this.filteredModels = query
      ? fuzzyFilter(this.allModels, query, m => `${m.displayName ?? ''} ${m.id} ${m.provider} ${m.modelName}`)
      : this.allModels;

    // Show "Use: query" only for a complete provider/model-shaped ID.
    // Plain search terms should select the best catalog match on Enter.
    const trimmed = query.trim();
    this.hasCustomItem =
      trimmed.length > 0 &&
      (trimmed.includes('/') || this.filteredModels.length === 0) &&
      this.filteredModels[0]?.id !== trimmed;

    const totalItems = this.filteredModels.length + (this.hasCustomItem ? 1 : 0);
    this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, totalItems - 1));
    this.updateList();
  }

  private makeCustomModelItem(id: string): ModelItem {
    return makeCustomModelItem(id, this.allModels);
  }

  private updateList(): void {
    // `null` stands for the custom "Use: <query>" row shown first when active.
    const rows: (ModelItem | null)[] = this.hasCustomItem ? [null, ...this.filteredModels] : this.filteredModels;
    this.list.setItems(rows, this.selectedIndex);
  }

  private renderRow(item: ModelItem | null, isSelected: boolean): string {
    if (!item) {
      const query = this.searchInput.getValue().trim();
      return isSelected
        ? theme.fg('accent', '→ ') + theme.bold(theme.fg('accent', `Use: ${query}`))
        : '  ' + theme.fg('muted', `Use: ${query}`);
    }

    const isCurrent = item.id === this.currentModelId;
    const label = item.displayName ?? item.id;
    const checkmark = isCurrent ? theme.fg('success', ' ✓') : '';
    const noKeyIndicator = !item.hasApiKey
      ? theme.fg('error', ' ✗') + theme.fg('muted', item.apiKeyEnvVar ? ` (${item.apiKeyEnvVar})` : ' (no key)')
      : '';

    if (isSelected) return theme.fg('accent', '→ ' + label) + checkmark + noKeyIndicator;
    const modelText = item.hasApiKey ? label : theme.fg('muted', label);
    return '  ' + modelText + checkmark + noKeyIndicator;
  }

  private confirmIndex(index: number): void {
    this.selectedIndex = index;
    this.updateList();
    this.handleInput('\r');
  }

  handleInput(keyData: string): void {
    const kb = getKeybindings();

    const totalItems = this.filteredModels.length + (this.hasCustomItem ? 1 : 0);

    // Up arrow
    if (kb.matches(keyData, 'tui.select.up')) {
      if (totalItems === 0) return;
      this.selectedIndex = this.selectedIndex === 0 ? totalItems - 1 : this.selectedIndex - 1;
      this.updateList();
      this.tui.requestRender();
    }
    // Down arrow
    else if (kb.matches(keyData, 'tui.select.down')) {
      if (totalItems === 0) return;
      this.selectedIndex = this.selectedIndex === totalItems - 1 ? 0 : this.selectedIndex + 1;
      this.updateList();
      this.tui.requestRender();
    }
    // Enter
    else if (kb.matches(keyData, 'tui.select.confirm')) {
      if (this.hasCustomItem && this.selectedIndex === 0) {
        const query = this.searchInput.getValue().trim();
        if (query) this.handleSelect(this.makeCustomModelItem(query));
      } else {
        const modelIndex = this.hasCustomItem ? this.selectedIndex - 1 : this.selectedIndex;
        const selected = this.filteredModels[modelIndex];
        if (selected) this.handleSelect(selected);
      }
    }
    // Escape or Ctrl+C
    else if (kb.matches(keyData, 'tui.select.cancel')) {
      this.onCancelCallback();
    }
    // Pass everything else to search input
    else {
      this.searchInput.handleInput(keyData);
      this.filterModels(this.searchInput.getValue());
      this.tui.requestRender();
    }
  }

  private handleSelect(model: ModelItem): void {
    this.onSelectCallback(model);
  }

  getSearchInput(): Input {
    return this.searchInput;
  }
}
