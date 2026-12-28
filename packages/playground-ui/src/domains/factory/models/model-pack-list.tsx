import { useRef, useState } from 'react';
import { ListHeading } from './list-heading';
import { ModelPackEditor } from './model-pack-editor';
import { ModelPackHeader } from './model-pack-header';
import { withPackRemoved, withPackSaved } from './model-pack-set';
import { ModelPackTimeline } from './model-pack-timeline';
import { defaultModelPack, LEGACY_MODEL_PACK_ID, legacyModelPackSet, MODEL_PACKS_MAX } from './model-packs';
import type { ModelPack, ModelPackModel, ModelPackSet, AvailableModelOption } from './model-packs';
import { PACK_CARD_CLASS, PACK_HEADER_CLASS, PACK_LIST_CLASS } from './pack-layout';
import { Button } from '@/ds/components/Button';

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Txt } from '@/ds/components/Txt';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { cn } from '@/utils/cn';
import { formatModelName, formatProviderName } from '@/utils/model';

function emptyPacksNote(startModelId: string | null | undefined): string {
  if (startModelId)
    return `No model packs yet. New sessions start on ${formatModelName(startModelId)}, the default for the connected ${formatProviderName(startModelId.split('/')[0] ?? '')} provider, with no fallbacks.`;
  if (startModelId === null) {
    return 'No model packs yet, and no start model is available here.';
  }
  return 'No model packs yet.';
}

export interface ModelPackListProps {
  label: string;
  packSet: ModelPackSet;
  models: AvailableModelOption[] | undefined;
  startModelId?: string | null;
  readOnly: boolean;
  /**
   * Saves the whole pack set. The list shows it saving until the promise settles, and the rejection's message when
   * it fails, so a host maps a failure to the words it wants by rejecting with them.
   */
  onSave(next: ModelPackSet): Promise<unknown>;
}

/** The text of a failed save, for the list's error line. */
function failureMessage(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

export function ModelPackList({ label, packSet, models, startModelId, readOnly, onSave }: ModelPackListProps) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [showOtherPacks, setShowOtherPacks] = useState(false);
  const defaultPackList = useRef<HTMLUListElement>(null);
  const focusAfterCreate = useRef<{ kind: 'cancel' } | { kind: 'save'; packId: string } | null>(null);
  const packs = packSet.modelPacks;
  const defaultPack = defaultModelPack(packSet);
  const otherPacks = packs.filter(pack => pack.id !== defaultPack?.id);
  const disabled = saving || creating;

  /** Saves through the host and keeps its failure; rejects as the host did. */
  const write = async (next: ModelPackSet) => {
    setSaving(true);
    setError(undefined);
    try {
      await onSave(next);
    } catch (caught) {
      setError(failureMessage(caught));
      throw caught;
    } finally {
      setSaving(false);
    }
  };
  const save = (next: ModelPackSet) =>
    write(next).then(
      () => true,
      () => false,
    );
  const savePack = (pack: ModelPack) => save(withPackSaved(packSet, pack));
  const makeDefault = async (packId: string) => {
    if (await save({ ...packSet, defaultModelPackId: packId })) defaultPackList.current?.focus();
  };
  // The editor shows the failure itself, so this rejects with it.
  const createPack = async (pack: ModelPack) => {
    await write(withPackSaved(packSet, pack));
    focusAfterCreate.current = { kind: 'save', packId: pack.id };
    setCreating(false);
    if (defaultPack) setShowOtherPacks(true);
  };
  const createFirstPack = async ([first]: ModelPackModel[]) => {
    if (!first) return;
    focusAfterCreate.current = { kind: 'save', packId: LEGACY_MODEL_PACK_ID };
    if (!(await save(legacyModelPackSet(first.modelId, first.thinkingLevel)))) focusAfterCreate.current = null;
  };
  const renderPack = (pack: ModelPack) => {
    const isDefault = pack.id === defaultPack?.id;
    return (
      <li
        key={pack.id}
        aria-label={pack.name}
        tabIndex={-1}
        ref={row => {
          const target = focusAfterCreate.current;
          if (row && !disabled && target?.kind === 'save' && target.packId === pack.id) {
            focusAfterCreate.current = null;
            row.focus();
          }
        }}
        className={cn('group/pack', PACK_CARD_CLASS)}
      >
        <div className={PACK_HEADER_CLASS}>
          <ModelPackHeader
            pack={pack}
            packSet={packSet}
            readOnly={readOnly}
            isDefault={isDefault}
            canDelete={!isDefault || otherPacks.length === 0}
            disabled={disabled}
            onSave={savePack}
            onMakeDefault={() => void makeDefault(pack.id)}
            onDelete={() => void save(withPackRemoved(packSet, pack.id))}
          />
        </div>
        <ModelPackTimeline
          entries={pack.models}
          models={models}
          disabled={disabled}
          onChange={readOnly ? undefined : entries => savePack({ ...pack, models: entries })}
        />
      </li>
    );
  };

  return (
    <div role="group" aria-label={label} className={PACK_LIST_CLASS}>
      <ListHeading label="Model packs">
        {!readOnly && !creating && packs.length > 0 && (
          <Button
            size="icon-sm"
            variant="ghost"
            tooltip="New pack"
            ref={button => {
              if (button && focusAfterCreate.current?.kind === 'cancel') {
                focusAfterCreate.current = null;
                button.focus();
              }
            }}
            disabled={saving || packs.length >= MODEL_PACKS_MAX}
            onClick={() => setCreating(true)}
          >
            <IconPlusMedium />
          </Button>
        )}
      </ListHeading>
      {!readOnly && !creating && packs.length >= MODEL_PACKS_MAX && (
        <Txt as="p" variant="caption" tone="muted">
          Up to {MODEL_PACKS_MAX} packs. Delete one to add another.
        </Txt>
      )}
      {!readOnly && creating && (
        <ModelPackEditor
          packSet={packSet}
          models={models}
          onSave={createPack}
          onCancel={() => {
            focusAfterCreate.current = { kind: 'cancel' };
            setCreating(false);
          }}
        />
      )}
      {packs.length === 0 && !creating && (
        <>
          <Txt as="p" variant="caption" tone="muted">
            {emptyPacksNote(startModelId)}
          </Txt>
          {!readOnly && (
            <ModelPackTimeline
              entries={[]}
              models={models}
              disabled={disabled}
              onChange={entries => createFirstPack(entries)}
            />
          )}
        </>
      )}
      {defaultPack && (
        <ul aria-label="Default pack" tabIndex={-1} ref={defaultPackList}>
          {renderPack(defaultPack)}
        </ul>
      )}
      {otherPacks.length > 0 && (
        <Collapsible open={showOtherPacks} onOpenChange={setShowOtherPacks}>
          <CollapsibleTrigger
            render={
              <Button variant="ghost" size="sm" align="start" className="w-full" iconEnd={<DisclosureChevron />}>
                Other packs ({otherPacks.length})
              </Button>
            }
          />
          <CollapsibleContent gap="title">
            <ul aria-label="Other packs" className="flex flex-col gap-2">
              {otherPacks.map(renderPack)}
            </ul>
          </CollapsibleContent>
        </Collapsible>
      )}
      {readOnly && (
        <Txt as="p" variant="caption" tone="muted">
          Only organization admins can change these packs.
        </Txt>
      )}
      {saving && (
        <Txt as="p" variant="caption" tone="muted" role="status">
          Saving model packs…
        </Txt>
      )}
      {!creating && error && (
        <Txt as="p" variant="caption" tone="destructive" role="alert">
          {error}
        </Txt>
      )}
    </div>
  );
}
