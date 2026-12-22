import { newestFirst } from '@mastra/core/llm/model-order';
import { useDeferredValue, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import {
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
  ModelPickerModel,
  ModelPickerProvider,
  ModelPickerValue,
} from './model-picker-types';
import { Button } from '@/ds/components/Button';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '@/ds/components/Command';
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

const isSameModel = (a: ModelPickerValue | undefined, provider: string, model: string) =>
  a?.provider === provider && a.model === model;

// "Opus 4.6" finds claude-opus-4-6: ids and queries compare as plain words.
const searchWords = (text: string) => text.toLowerCase().replace(/[-_./:~]/g, ' ');

/** Entries whose lab or id hold every word of the query, an exact id first, then in the order given. */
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
  return matches.toSorted((a, b) => Number(isExact(b)) - Number(isExact(a)));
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

/** The "+" in the search row sits inside the command root: its keys stop here so Enter presses it, not a model. */
const keepKeysFromList = (event: KeyboardEvent) => {
  if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation();
};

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

  // `~…-latest` aliases and deprecated models stay out of the list unless one is already saved.
  const isListed = ({ id, deprecated }: ModelPickerModel) =>
    isSameModel(value, providerId, id) ||
    (!isModelAlias(id) && (!deprecated || isSameModel(defaultModel, providerId, id)));
  const entries: ModelPickerEntry[] = newestFirst((provider?.models ?? []).filter(isListed)).map(model => ({
    model,
    lab: modelLab(providerId, model.id),
  }));
  const custom = deferredQuery === query && query ? customModel?.(query.trim()) : undefined;
  const pick = (entry: ModelPickerEntry) => onSelect({ provider: providerId, model: entry.model.id });
  const row = (entry: ModelPickerEntry) => (
    <ModelPickerOption
      key={entry.model.id}
      providerId={providerId}
      entry={entry}
      selected={isSameModel(value, providerId, entry.model.id)}
      isDefault={isSameModel(defaultModel, providerId, entry.model.id)}
      onSelect={() => pick(entry)}
      sheet={sheet}
    />
  );

  let list: ReactNode;
  if (deferredQuery) {
    const matches = searchEntries(entries, deferredQuery, providerId);
    list = (
      <CommandGroup>
        {matches.slice(0, MAX_SEARCH_RESULTS).map(row)}
        {matches.length > MAX_SEARCH_RESULTS ? (
          <Txt as="p" variant="caption" tone="muted" className={modelPickerStyles.note}>
            Refine the search to see more.
          </Txt>
        ) : null}
      </CommandGroup>
    );
  } else {
    const labs = groupByLab(entries, featured);
    const { top, rest, topLabs } = splitFeatured(labs, featured);
    // A picked alias is listed but isn't one of the provider's models: it doesn't count toward folding.
    const countModels = (list: ModelPickerEntry[]) => list.filter(entry => !isModelAlias(entry.model.id)).length;
    const total = countModels(entries);
    const hidden = rest.reduce((count, lab) => count + countModels(lab.entries), 0);
    // Nothing featured (a provider of unknown labs), or too little to fold away: the whole list, by lab.
    const collapsible = top.length > 0 && hidden > MAX_UNFOLDED_REST && total > MAX_UNFOLDED_LIST;
    const group = (lab: ModelPickerLab, heading = lab.name, key = lab.id, models = lab.entries) => (
      <CommandGroup key={key} heading={heading}>
        {models.map(row)}
      </CommandGroup>
    );
    const [onlyLab] = labs;
    list =
      labs.length === 1 && onlyLab ? (
        // One lab (a direct provider): all its models, featured families first, then newest first.
        <CommandGroup>{orderedByFeatured(onlyLab, featured).map(row)}</CommandGroup>
      ) : collapsible ? (
        <>
          {top.map(lab => group(lab))}
          <CommandGroup>
            <CommandItem value="action:show-all" aria-expanded={showAll} onSelect={() => setShowAll(!showAll)}>
              <DisclosureChevron tone="muted" />
              <span className="text-muted-foreground">{showAll ? 'Show fewer' : `Show all ${total} models`}</span>
            </CommandItem>
          </CommandGroup>
          {showAll
            ? rest.map(lab => group(lab, topLabs.has(lab.id) ? `More from ${lab.name}` : lab.name, `rest:${lab.id}`))
            : null}
        </>
      ) : (
        labs.map(lab => group(lab, lab.name, lab.id, orderedByFeatured(lab, featured)))
      );
  }

  return (
    <>
      {header}
      <Command
        loop
        shouldFilter={false}
        data-heading-case="sentence"
        className={cn(modelPickerStyles.command, sheet ? modelPickerStyles.sheet : modelPickerStyles.popoverCommand)}
      >
        <div className={modelPickerStyles.header}>
          <CommandInput
            placeholder="Search models"
            value={query}
            onValueChange={setQuery}
            wrapperClassName={modelPickerStyles.searchWrapper}
            className={modelPickerStyles.searchInput}
            rightSlot={
              addProvider ? (
                <Button
                  onKeyDown={keepKeysFromList}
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
              ) : undefined
            }
          />
        </div>
        <CommandList
          scrollArea
          className={modelPickerStyles.list}
          scrollAreaClassName={modelPickerStyles.listScrollArea}
          scrollAreaViewportClassName={cn(modelPickerStyles.listViewport, sheet && 'max-h-[45dvh]')}
        >
          <CommandEmpty className={modelPickerStyles.empty}>No matching model.</CommandEmpty>
          {list}
          {custom ? (
            <CommandGroup>
              <CommandItem value={`custom:${custom.provider}/${custom.model}`} onSelect={() => onSelect(custom)}>
                <IconPlusMedium aria-hidden />
                <span className="truncate">
                  Use {custom.provider}/{custom.model}
                </span>
              </CommandItem>
            </CommandGroup>
          ) : null}
          {reset && !deferredQuery ? (
            <>
              <CommandSeparator className="-mx-1 my-1" />
              <CommandGroup>
                <CommandItem value="action:reset" keywords={['reset', 'default', 'model']} onSelect={reset.onClick}>
                  <IconArrowRotateCounterClockwise aria-hidden />
                  <span>{reset.label}</span>
                </CommandItem>
              </CommandGroup>
            </>
          ) : null}
        </CommandList>
      </Command>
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
