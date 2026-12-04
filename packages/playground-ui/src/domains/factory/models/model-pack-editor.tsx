import { useState } from 'react';
import type { FormEvent } from 'react';
import { modelPackNameError } from './model-pack-set';
import { ModelPackTimeline } from './model-pack-timeline';
import { MODEL_PACK_NAME_MAX } from './model-packs';
import type { ModelPack, ModelPackModel, ModelPackSet, AvailableModelOption } from './model-packs';
import { Button } from '@/ds/components/Button';

import { Input } from '@/ds/components/Input';
import { Txt } from '@/ds/components/Txt';
import { SettingsRow } from '@/ds/new/settings';

interface ModelPackEditorProps {
  packSet: ModelPackSet;
  models: AvailableModelOption[] | undefined;
  /** Saves the new pack. The editor shows it saving until the promise settles, and the rejection's message. */
  onSave(pack: ModelPack): Promise<unknown>;
  onCancel(): void;
}

export function ModelPackEditor({ packSet, models, onSave, onCancel }: ModelPackEditorProps) {
  const [name, setName] = useState('');
  const [entries, setEntries] = useState<ModelPackModel[]>([]);
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const nameError = modelPackNameError(packSet, name);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (saving || nameError || entries.length === 0) return;
    setSaving(true);
    setError(undefined);
    try {
      await onSave({ id: crypto.randomUUID(), name: name.trim(), models: entries });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      aria-label="New pack"
      onSubmit={event => void submit(event)}
      className="border-border1 flex min-w-0 flex-col gap-3 rounded-lg border p-3"
    >
      <SettingsRow label="Name" errorMsg={submitted ? nameError : undefined} controlPlacement="below">
        <Input
          autoFocus
          value={name}
          maxLength={MODEL_PACK_NAME_MAX}
          placeholder="Build"
          disabled={saving}
          onChange={event => setName(event.target.value)}
        />
      </SettingsRow>
      <ModelPackTimeline entries={entries} models={models} disabled={saving} onChange={setEntries} />
      {submitted && entries.length === 0 && (
        <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
          Choose a model before saving.
        </Txt>
      )}
      {error && (
        <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
          {error}
        </Txt>
      )}
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={saving}>
          Save
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
