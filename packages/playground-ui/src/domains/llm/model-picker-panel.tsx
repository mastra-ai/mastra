import { useDeferredValue, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { ModelNotice } from './model-notice';
import { ModelPickerOption } from './model-picker-option';
import { ModelPickerProviderFilter } from './model-picker-provider-filter';
import { ModelPickerProviderOption } from './model-picker-provider-option';
import { modelPickerStyles } from './model-picker-styles';
import type {
  ModelPickerAddProvider,
  ModelPickerLeadingOption,
  ModelPickerModel,
  ModelPickerProvider,
  ModelPickerValue,
} from './model-picker-types';
import { Badge } from '@/ds/components/Badge';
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
import { Txt } from '@/ds/components/Txt';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { cn } from '@/utils/cn';
import { compareModelReleaseDates } from '@/utils/model';

// Catalogs run to thousands of models; rendering them all freezes the list.
const MAX_SEARCH_RESULTS = 50;
// A gateway catalog holds thousands of models; rendering them all as cmdk items takes seconds.
// Past this many, the unfiltered list keeps only the newest models; a provider filter or a search reaches the rest.
const MAX_LISTED_MODELS = 200;
const MODELS_PER_PROVIDER_WHEN_CAPPED = 5;
// Each pill carries a tooltip; hundreds of them stall opening. The rest wait behind "+N".
const MAX_PROVIDER_PILLS = 12;

const newestRelease = (provider: ModelPickerProvider) =>
  provider.models.reduce<string | undefined>(
    (latest, model) => (compareModelReleaseDates(model.releaseDate, latest) < 0 ? model.releaseDate : latest),
    undefined,
  );

/** The providers with the newest models, keeping the picked, default and filtered ones in the row. */
function busiestProviders(providers: ModelPickerProvider[], pinnedIds: ReadonlyArray<string | undefined>) {
  const pinned = (provider: ModelPickerProvider) => pinnedIds.includes(provider.id);
  const newest = new Map(providers.map(provider => [provider, newestRelease(provider)]));
  const ranked = providers.toSorted(
    (a, b) => Number(pinned(b)) - Number(pinned(a)) || compareModelReleaseDates(newest.get(a), newest.get(b)),
  );
  const kept = new Set(ranked.slice(0, MAX_PROVIDER_PILLS));
  return providers.filter(provider => kept.has(provider));
}

const byReleaseDate = (a: ModelPickerModel, b: ModelPickerModel) =>
  compareModelReleaseDates(a.releaseDate, b.releaseDate) || a.id.localeCompare(b.id);

const isSameModel = (a: ModelPickerValue | undefined, provider: string, model: string) =>
  a?.provider === provider && a.model === model;

// "Opus 4.6" finds claude-opus-4-6: ids and queries compare as plain words.
const searchWords = (text: string) => text.toLowerCase().replace(/[-_./:]/g, ' ');

const searchPhrase = (text: string) => searchWords(text).split(' ').filter(Boolean).join(' ');

type ModelMatch = { provider: ModelPickerProvider; model: ModelPickerModel };

/**
 * Models whose provider name, provider id or model id hold every word of the query, in the order of
 * `providers`, after the models whose id or `provider/id` is the query itself. Newer models can share
 * every word of an older one's id, so the exact id is the only query that reaches it once the list is
 * capped. Runs on each keystroke over catalogs of thousands, so it sorts only the matches and stops
 * collecting them once it has more than the list shows.
 */
function searchModels(providers: ModelPickerProvider[], query: string) {
  const phrase = searchPhrase(query);
  const words = phrase.split(' ');
  const exact: ModelMatch[] = [];
  const matches: ModelMatch[] = [];
  for (const provider of providers) {
    const providerId = searchPhrase(provider.id);
    const providerText = searchWords(`${provider.name} ${provider.id}`);
    const found: ModelPickerModel[] = [];
    for (const model of provider.models) {
      const modelId = searchPhrase(model.id);
      if (modelId === phrase || `${providerId} ${modelId}` === phrase) exact.push({ provider, model });
      else if (matches.length <= MAX_SEARCH_RESULTS && words.every(word => `${providerText} ${modelId}`.includes(word)))
        found.push(model);
    }
    for (const model of found.toSorted(byReleaseDate)) matches.push({ provider, model });
  }
  return [...exact, ...matches];
}

export interface ModelPickerPanelProps {
  providers: ModelPickerProvider[];
  value?: ModelPickerValue;
  defaultModel?: ModelPickerValue;
  onSelect: (value: ModelPickerValue) => void;
  customModel?: (query: string) => ModelPickerValue | undefined;
  /** Provider the list opens filtered to; "All" when unset. */
  initialProviderFilter?: string;
  renderProviderIcon: (providerId: string) => ReactNode;
  header?: ReactNode;
  settings?: ReactNode;
  addProvider?: ModelPickerAddProvider;
  reset?: { label: string; onClick: () => void };
  leadingOption?: ModelPickerLeadingOption;
  /** Closes the picker: after the "+" link, or a notice's action. */
  onAddProvider: () => void;
  /** Bottom-sheet layout: 44px touch targets and a taller list. */
  sheet: boolean;
}

/**
 * The filter pills and the "+" link sit inside the command root, which takes Enter and the arrow keys for the list.
 * Their keys stop here so Enter presses the focused control instead of picking the highlighted model. Escape and Tab
 * still reach the popover and its focus handling.
 */
const keepKeysFromList = (event: KeyboardEvent) => {
  if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation();
};

/** A provider's group heading, with a Recommended badge on the one to start with. */
function GroupHeading({ provider }: { provider: ModelPickerProvider }) {
  if (!provider.recommended) return provider.name;
  return (
    <span className="flex items-center gap-1.5">
      {provider.name}
      <Badge variant="success" size="xs" className="normal-case">
        Recommended
      </Badge>
    </span>
  );
}

/** Search, provider filters, the model list and the selected model's settings. */
export function ModelPickerPanel({
  providers,
  value,
  defaultModel,
  onSelect,
  customModel,
  initialProviderFilter,
  renderProviderIcon,
  header,
  settings,
  addProvider,
  reset,
  leadingOption,
  onAddProvider,
  sheet,
}: ModelPickerPanelProps) {
  // The popover and sheet unmount when closed, so each open starts with a fresh search and filter.
  const [query, setQuery] = useState('');
  const [providerFilter, setProviderFilter] = useState(initialProviderFilter);
  const [browsingMore, setBrowsingMore] = useState(false);
  // Typing stays ahead of the list, which catches up with the latest query.
  const deferredQuery = useDeferredValue(query);
  // Providers without credentials wait behind "+N" (or a search) unless picked or filtered to.
  const inRow = (provider: ModelPickerProvider) =>
    provider.recommended ||
    provider.connected !== false ||
    provider.id === value?.provider ||
    provider.id === providerFilter;
  const inRowProviders = providers.filter(inRow);
  const usable =
    inRowProviders.length > MAX_PROVIDER_PILLS
      ? busiestProviders(inRowProviders, [
          value?.provider,
          defaultModel?.provider,
          providerFilter,
          ...inRowProviders.filter(provider => provider.recommended).map(provider => provider.id),
        ])
      : inRowProviders;
  const others = providers.filter(provider => !usable.includes(provider));
  const filtering = usable.length > 1 || others.length > 0;
  const shownProviders = providerFilter ? usable.filter(provider => provider.id === providerFilter) : usable;
  const matches = deferredQuery ? searchModels([...usable, ...others], deferredQuery) : [];
  const custom = deferredQuery === query && query ? customModel?.(query.trim()) : undefined;
  const filterTo = (providerId: string | undefined) => {
    setProviderFilter(providerId);
    setBrowsingMore(false);
  };
  // What stops the provider in view (the one filtered to, else the picked one) shows under the filters.
  const inView = providers.find(provider => provider.id === (providerFilter ?? value?.provider));
  // A lone group's provider is already on screen (the trigger, or the pressed filter), so it needs no heading.
  const mixedProviders = shownProviders.length > 1;
  // A picked provider filter lists all its models: it is how a capped list reaches the rest.
  const capped =
    !providerFilter &&
    shownProviders.reduce((total, provider) => total + provider.models.length, 0) > MAX_LISTED_MODELS;
  const modelsPerProvider = mixedProviders ? MODELS_PER_PROVIDER_WHEN_CAPPED : MAX_LISTED_MODELS;
  const renderOption = (provider: ModelPickerProvider, model: ModelPickerModel) => (
    <ModelPickerOption
      key={`${provider.id}/${model.id}`}
      provider={provider}
      model={model}
      selected={isSameModel(value, provider.id, model.id)}
      isDefault={isSameModel(defaultModel, provider.id, model.id)}
      onSelect={() => onSelect({ provider: provider.id, model: model.id })}
      renderProviderIcon={renderProviderIcon}
    />
  );
  // Capped, a provider shows its newest models plus the picked and default ones, so neither drops off the list.
  const listedModels = (provider: ModelPickerProvider) => {
    const sorted = provider.models.toSorted(byReleaseDate);
    if (!capped) return sorted;
    return sorted.filter(
      (model, index) =>
        index < modelsPerProvider ||
        isSameModel(value, provider.id, model.id) ||
        isSameModel(defaultModel, provider.id, model.id),
    );
  };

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
            wrapperClassName={cn(modelPickerStyles.searchWrapper, addProvider && 'pr-1')}
            className={modelPickerStyles.searchInput}
            rightSlot={
              addProvider ? (
                <Button
                  onKeyDown={keepKeysFromList}
                  variant="ghost"
                  size="icon-sm"
                  className={cn('shrink-0', sheet && 'size-11')}
                  aria-label={addProvider.label}
                  tooltip={addProvider.label}
                  render={addProvider.render}
                  onClick={onAddProvider}
                >
                  <IconPlusMedium aria-hidden />
                </Button>
              ) : undefined
            }
          />
          {filtering ? (
            <div onKeyDown={keepKeysFromList}>
              <ModelPickerProviderFilter
                providers={usable}
                value={providerFilter}
                onChange={filterTo}
                moreCount={others.length}
                browsingMore={browsingMore}
                onBrowseMore={() => {
                  setProviderFilter(undefined);
                  setBrowsingMore(true);
                }}
                renderProviderIcon={renderProviderIcon}
                sheet={sheet}
              />
            </div>
          ) : null}
          {inView?.notice && !deferredQuery && !browsingMore ? (
            <div
              className="px-[calc(var(--spacing)*2+1px)] pt-0.5 pb-1.5"
              onKeyDown={keepKeysFromList}
              // Its action leads somewhere else (a page, a dialog), so the picker steps aside.
              onClick={event => {
                if (event.target instanceof Element && event.target.closest('a, button')) onAddProvider();
              }}
            >
              <ModelNotice role="status" action={inView.notice.action}>
                {inView.notice.message}
              </ModelNotice>
            </div>
          ) : null}
        </div>
        <CommandList
          scrollArea
          className={modelPickerStyles.list}
          scrollAreaClassName={modelPickerStyles.listScrollArea}
          scrollAreaViewportClassName={cn(modelPickerStyles.listViewport, sheet && 'max-h-[45dvh]')}
        >
          <CommandEmpty className={modelPickerStyles.empty}>No matching model.</CommandEmpty>
          {leadingOption && isLeadingOptionShown(leadingOption.label, deferredQuery, browsingMore) ? (
            <CommandGroup>
              <CommandItem value={`leading:${leadingOption.label}`} onSelect={leadingOption.onSelect}>
                {leadingOption.icon ? (
                  <span aria-hidden className="flex shrink-0">
                    {leadingOption.icon}
                  </span>
                ) : null}
                <span className="truncate">{leadingOption.label}</span>
                {leadingOption.selected ? <IconCheckmark2Medium aria-hidden className="ml-auto shrink-0" /> : null}
              </CommandItem>
            </CommandGroup>
          ) : null}
          {deferredQuery ? (
            <CommandGroup>
              {matches.slice(0, MAX_SEARCH_RESULTS).map(({ provider, model }) => renderOption(provider, model))}
              {matches.length > MAX_SEARCH_RESULTS ? (
                <Txt as="p" variant="caption" tone="muted" className={modelPickerStyles.note}>
                  Refine the search to see more.
                </Txt>
              ) : null}
            </CommandGroup>
          ) : browsingMore ? (
            <CommandGroup
              heading={others.some(provider => provider.connected !== false) ? 'More providers' : 'Not connected'}
            >
              {others.map(provider => (
                <ModelPickerProviderOption
                  key={provider.id}
                  provider={provider}
                  onSelect={() => filterTo(provider.id)}
                  renderProviderIcon={renderProviderIcon}
                />
              ))}
            </CommandGroup>
          ) : (
            <>
              {shownProviders.map(provider => (
                <CommandGroup
                  key={provider.id}
                  heading={mixedProviders ? <GroupHeading provider={provider} /> : undefined}
                >
                  {listedModels(provider).map(model => renderOption(provider, model))}
                </CommandGroup>
              ))}
              {capped ? (
                <Txt as="p" variant="caption" tone="muted" className={modelPickerStyles.note}>
                  {filtering ? 'Search or pick a provider to see all models.' : 'Search to see the rest.'}
                </Txt>
              ) : null}
            </>
          )}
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
          {reset && !deferredQuery && !browsingMore ? (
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
      {settings ? <div className={cn('shrink-0 border-t border-border p-3', sheet && 'px-4')}>{settings}</div> : null}
    </>
  );
}

/** The leading option heads the list and stays while a search matches it. Browsing more providers hides it. */
function isLeadingOptionShown(label: string, query: string, browsingMore: boolean) {
  const search = query.trim().toLowerCase();
  if (!search) return !browsingMore;
  return label.toLowerCase().includes(search);
}
