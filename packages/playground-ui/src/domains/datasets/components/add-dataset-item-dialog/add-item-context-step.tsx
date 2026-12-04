import type { DatasetRecord } from '@mastra/client-js';
import { DatasetItemFields } from '../dataset-item-fields-compound';
import { useDatasetItemFieldErrors } from '../dataset-item-fields-errors';
import type { AddItemDraft } from './build-add-item-payload';
import { CollapsibleSettingsRow } from './collapsible-settings-row';
import { TrajectoryEditor } from './trajectory-editor';
import { SettingsContainer } from '@/ds/new/settings';

type ContextStepDraft = Pick<
  AddItemDraft,
  'requestContextEnabled' | 'requestContext' | 'trajectoryEnabled' | 'ordering' | 'trajectorySteps'
>;

export interface AddItemContextStepProps {
  draft: ContextStepDraft;
  /** Changes the draft from its current value, so quick edits to the steps build on each other. */
  onChange: (patch: (current: ContextStepDraft) => Partial<ContextStepDraft>) => void;
  /** The dataset's request context schema: its keys prefill the editor's placeholder. */
  requestContextSchema?: DatasetRecord['requestContextSchema'];
  /** The tools of the agents the dataset targets, offered as trajectory steps. */
  toolNames: string[];
}

/** The keys of the dataset's request context schema, as a JSON object to fill in. */
const requestContextPlaceholder = (schema: unknown) => {
  const properties = typeof schema === 'object' && schema !== null && 'properties' in schema ? schema.properties : {};
  const keys = typeof properties === 'object' && properties !== null ? Object.keys(properties) : [];
  if (keys.length === 0) return '{ "tenantId": "acme" }';
  return JSON.stringify(Object.fromEntries(keys.map(key => [key, ''])), null, 2);
};

/** The last, optional step: values passed to the run, and the steps the target should take. */
export function AddItemContextStep({ draft, onChange, requestContextSchema, toolNames }: AddItemContextStepProps) {
  const { formError: trajectoryError } = useDatasetItemFieldErrors('expectedTrajectory');

  return (
    <SettingsContainer>
      <CollapsibleSettingsRow
        label="Request context"
        description="Values passed to the target when this item runs."
        enabled={draft.requestContextEnabled}
        onEnabledChange={requestContextEnabled => onChange(() => ({ requestContextEnabled }))}
      >
        <DatasetItemFields.RequestContext
          value={draft.requestContext}
          onChange={requestContext => onChange(() => ({ requestContext }))}
          label={null}
          editorLabel="Request context JSON"
          placeholder={requestContextPlaceholder(requestContextSchema)}
          className="min-h-30"
        />
      </CollapsibleSettingsRow>
      <CollapsibleSettingsRow
        label="Expected trajectory"
        description="The steps the target should take to produce its answer."
        enabled={draft.trajectoryEnabled}
        onEnabledChange={trajectoryEnabled => onChange(() => ({ trajectoryEnabled }))}
        errorMsg={trajectoryError}
      >
        <TrajectoryEditor
          ordering={draft.ordering}
          onOrderingChange={ordering => onChange(() => ({ ordering }))}
          steps={draft.trajectorySteps}
          onStepsChange={change => onChange(current => ({ trajectorySteps: change(current.trajectorySteps) }))}
          toolNames={toolNames}
        />
      </CollapsibleSettingsRow>
    </SettingsContainer>
  );
}
