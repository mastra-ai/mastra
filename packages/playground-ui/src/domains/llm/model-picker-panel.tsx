import { useDeferredValue, useState } from 'react';
import type { ReactNode } from 'react';
import {
  byNewest,
  featuredEntries,
  groupByLab,
  isModelAlias,
  labName,
  modelLab,
  modelPath,
  providerMenuOrder,
} from './model-picker-labs';
import type { ModelPickerEntry, ModelPickerLab } from './model-picker-labs';
import { ModelPickerOption } from './model-picker-option';
import { ModelPickerProviderBar } from './model-picker-provider-bar';
import { modelPickerStyles } from './model-picker-styles';
import type {
  ModelPickerAddProvider,
  ModelPickerFeatured,
  ModelPickerProvider,
  ModelPickerValue,
} from './model-picker-types';
import { Button } from '@/ds/components/Button';
import {
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxRoot,
  ComboboxSearch,
  ComboboxSeparator,
} from '@/ds/components/Combobox';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Txt } from '@/ds/components/Txt';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { cn } from '@/utils/cn';

// Catalogs run to thousands of models; rendering them all freezes the list.
const MAX_SEARCH_RESULTS = 50;
/** "Show all" folds away only a real remainder: more than this many models, from a list longer than the next. */
const MAX_UNFOLDED_REST = 5;
const MAX_UNFOLDED_LIST = 12;

// The action rows' values, beside the models' `provider/model` ones.
const SHOW_ALL = 'action:show-all';
const CUSTOM = 'action:custom';
const RESET = 'action:reset';

const isSameModel = (a: ModelPickerValue | undefined, provider: string, model: string) =>
  a?.provider === provider && a.model === model;

// "Opus 4.6" finds claude-opus-4-6: ids and queries compare as plain words.
const searchWords = (text: string) => text.toLowerCase().replace(/[-_./:~]/g, ' ');

/** Entries whose lab or id hold every word of the query, an exact id first, then newest first. */
function searchEntries(entries: ModelPickerEntry[], query: string, providerId: string) {
  const phrase = searchWords(query).split(' ').filter(Boolean);
  const exact = phrase.join(' ');
  // The bare id or the path the row shows ("openai/gpt-5"), which can hold a provider id ("openai-codex") the words miss.
  const isExact = (entry: ModelPickerEntry) =>
    [entry.model.id, modelPath(providerId, entry.model.id)].some(id => searchWords(id).trim() === exact);
  const matches = entries.filter(entry => {
    if (isExact(entry)) return true;
    const text = searchWords(`${labName(entry.lab)} ${entry.lab} ${entry.model.id}`);
    return phrase.every(word => text.includes(word));
  });
  return matches.toSorted((a, b) => Number(isExact(b)) - Number(isExact(a)) || byNewest(a, b));
}

/** The labs' featured models on top, and everything else under them. */
function splitFeatured(labs: ModelPickerLab[], featured: ModelPickerFeatured) {
  const top = labs.map(lab => ({ ...lab, entries: featuredEntries(lab, featured) })).filter(lab => lab.entries.length);
  const onTop = new Set(top.flatMap(lab => lab.entries));
  const rest = labs
    .map(lab => ({ ...lab, entries: lab.entries.filter(entry => !onTop.has(entry)) }))
    .filter(lab => lab.entries.length);
  return { top, rest, topLabs: new Set(top.map(lab => lab.id)) };
}

/** One lab's models with its featured ones first, in their order. */
function orderedByFeatured(lab: ModelPickerLab, featured: ModelPickerFeatured) {
  const top = featuredEntries(lab, featured);
  return [...top, ...lab.entries.filter(entry => !top.includes(entry))];
}

export interface ModelPickerPanelProps {
  providers: ModelPickerProvider[];
  value?: ModelPickerValue;
  defaultModel?: ModelPickerValue;
  onSelect: (value: ModelPickerValue) => void;
  customModel?: (query: string) => ModelPickerValue | undefined;
  featured: ModelPickerFeatured;
  header?: ReactNode;
  settings?: ReactNode;
  addProvider?: ModelPickerAddProvider;
  reset?: { label: string; onClick: () => void };
  /** Closes the picker: after the "+" link, or a notice's action. */
  onClose: () => void;
  /** Bottom-sheet layout: 44px touch targets and a taller list. */
  sheet: boolean;
}

/**
 * Search, one provider's models by the lab that made them, the provider they run on, and the selected model's
 * settings. The list opens on each lab's featured models; one row at its end shows the rest.
 */
export function ModelPickerPanel({
  providers,
  value,
  defaultModel,
  onSelect,
  customModel,
  featured,
  header,
  settings,
  addProvider,
  reset,
  onClose,
  sheet,
}: ModelPickerPanelProps) {
  const menuProviders = providerMenuOrder(providers);
  const pickedProvider = providers.some(provider => provider.id === value?.provider) ? value?.provider : undefined;
  // The popover and sheet unmount when closed, so each open starts on the picked model's provider, unfiltered.
  const [providerId, setProviderId] = useState(() => pickedProvider ?? menuProviders[0]?.id ?? '');
  // A pick made while it's open (a pack, the thinking level) moves it to that model's provider.
  const [shownPick, setShownPick] = useState(pickedProvider);
  if (pickedProvider !== shownPick) {
    setShownPick(pickedProvider);
    if (pickedProvider) setProviderId(pickedProvider);
  }
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  // The provider in view left the list while it's open: show one that's still there.
  if (!providers.some(entry => entry.id === providerId) && menuProviders.length > 0) {
    setProviderId(pickedProvider ?? menuProviders[0]?.id ?? '');
    setShowAll(false);
  }
  // Typing stays ahead of the list, which catches up with the latest query.
  const deferredQuery = useDeferredValue(query);
  const provider = providers.find(entry => entry.id === providerId);

  // `~…-latest` aliases stay out of the list unless one is already saved.
  const entries: ModelPickerEntry[] = (provider?.models ?? [])
    .filter(model => !isModelAlias(model.id) || isSameModel(value, providerId, model.id))
    .map(model => ({ model, lab: modelLab(providerId, model.id) }));
  const custom = deferredQuery === query && query ? customModel?.(query.trim()) : undefined;
  const modelValue = (model: string) => `${providerId}/${model}`;
  const row = (entry: ModelPickerEntry) => (
    <ModelPickerOption
      key={entry.model.id}
      value={modelValue(entry.model.id)}
      providerId={providerId}
      entry={entry}
      selected={isSameModel(value, providerId, entry.model.id)}
      isDefault={isSameModel(defaultModel, providerId, entry.model.id)}
      onSelect={() => onSelect({ provider: providerId, model: entry.model.id })}
      sheet={sheet}
    />
  );

  // The list's blocks in order: groups of models, and the row that folds the rest away.
  type Block = { key: string; heading?: string; entries: ModelPickerEntry[] } | 'show-all';
  let blocks: Block[];
  let refine = false;
  let total = 0;
  if (deferredQuery) {
    const matches = searchEntries(entries, deferredQuery, providerId);
    refine = matches.length > MAX_SEARCH_RESULTS;
    blocks = [{ key: 'matches', entries: matches.slice(0, MAX_SEARCH_RESULTS) }];
  } else {
    const labs = groupByLab(entries, featured);
    const { top, rest, topLabs } = splitFeatured(labs, featured);
    // A picked alias is listed but isn't one of the provider's models: it doesn't count toward folding.
    const countModels = (list: ModelPickerEntry[]) => list.filter(entry => !isModelAlias(entry.model.id)).length;
    total = countModels(entries);
    const hidden = rest.reduce((count, lab) => count + countModels(lab.entries), 0);
    // Nothing featured (a provider of unknown labs), or too little to fold away: the whole list, by lab.
    const collapsible = top.length > 0 && hidden > MAX_UNFOLDED_REST && total > MAX_UNFOLDED_LIST;
    const [onlyLab] = labs;
    blocks =
      labs.length === 1 && onlyLab
        ? // One lab (a direct provider): all its models, featured families first, then newest first.
          [{ key: onlyLab.id, entries: orderedByFeatured(onlyLab, featured) }]
        : collapsible
          ? [
              ...top.map(lab => ({ key: lab.id, heading: lab.name, entries: lab.entries })),
              'show-all' as const,
              ...(showAll
                ? rest.map(lab => ({
                    key: `rest:${lab.id}`,
                    heading: topLabs.has(lab.id) ? `More from ${lab.name}` : lab.name,
                    entries: lab.entries,
                  }))
                : []),
            ]
          : labs.map(lab => ({ key: lab.id, heading: lab.name, entries: orderedByFeatured(lab, featured) }));
  }
  const showReset = reset && !deferredQuery;
  // Every row's value, in the order they show: the list is filtered here, so the combobox keeps it as it is.
  const items = [
    ...blocks.flatMap(block =>
      block === 'show-all' ? [SHOW_ALL] : block.entries.map(entry => modelValue(entry.model.id)),
    ),
    ...(custom ? [CUSTOM] : []),
    ...(showReset ? [RESET] : []),
  ];

  return (
    <>
      {header}
      <ComboboxRoot
        inline
        open
        items={items}
        filter={null}
        autoHighlight
        // The host owns the picked model and rows act on their own click, so the list holds no value of its own.
        value={null}
        onValueChange={(_, details) => details.cancel()}
        inputValue={query}
        onInputValueChange={setQuery}
      >
        <div className={sheet ? modelPickerStyles.sheet : 'contents'}>
          <ComboboxSearch placeholder="Search models" aria-label="Search models">
            {addProvider ? (
              <Button
                variant="ghost"
                size="icon-sm"
                // Sits 4px into the search row's inset, so the button's edge lines up with the rows below.
                className={cn('-mr-1 shrink-0', sheet && 'size-11')}
                aria-label={addProvider.label}
                tooltip={addProvider.label}
                render={addProvider.render}
                onClick={onClose}
              >
                <IconPlusMedium aria-hidden />
              </Button>
            ) : null}
          </ComboboxSearch>
          <ComboboxEmpty>No matching model.</ComboboxEmpty>
          <ComboboxList maxHeight={sheet ? '45dvh' : undefined}>
            {blocks.map(block =>
              block === 'show-all' ? (
                <ComboboxGroup key={SHOW_ALL}>
                  <ComboboxItem value={SHOW_ALL} aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
                    <DisclosureChevron tone="muted" />
                    <span className="text-muted-foreground">{showAll ? 'Show fewer' : `Show all ${total} models`}</span>
                  </ComboboxItem>
                </ComboboxGroup>
              ) : (
                <ComboboxGroup key={block.key}>
                  {block.heading ? <ComboboxLabel>{block.heading}</ComboboxLabel> : null}
                  {block.entries.map(row)}
                </ComboboxGroup>
              ),
            )}
            {refine ? (
              <Txt as="p" variant="caption" tone="muted" className={modelPickerStyles.note}>
                Refine the search to see more.
              </Txt>
            ) : null}
            {custom ? (
              <ComboboxItem value={CUSTOM} onClick={() => onSelect(custom)}>
                <IconPlusMedium aria-hidden />
                <span className="truncate">
                  Use {custom.provider}/{custom.model}
                </span>
              </ComboboxItem>
            ) : null}
            {showReset ? (
              <>
                <ComboboxSeparator />
                <ComboboxItem value={RESET} onClick={reset.onClick}>
                  <IconArrowRotateCounterClockwise aria-hidden />
                  <span>{reset.label}</span>
                </ComboboxItem>
              </>
            ) : null}
          </ComboboxList>
        </div>
      </ComboboxRoot>
      <ModelPickerProviderBar
        providers={menuProviders}
        value={providerId}
        onChange={next => {
          setProviderId(next);
          setShowAll(false);
        }}
        onAction={onClose}
        sheet={sheet}
      />
      {settings ? <div className={cn('shrink-0 border-t border-border p-3', sheet && 'px-4')}>{settings}</div> : null}
    </>
  );
}
