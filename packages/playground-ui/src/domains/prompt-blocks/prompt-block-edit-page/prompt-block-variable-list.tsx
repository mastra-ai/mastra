import { PromptBlockVariableField } from './prompt-block-variable-field';
import { JSONSchemaForm, useJSONSchemaForm } from '@/ds/components/JSONSchemaForm';
import { SettingsContainer } from '@/ds/new/settings';

/** One inset row per variable; nothing until the first one is added. Render inside `JSONSchemaForm.Root`. */
export function PromptBlockVariableList() {
  const { fields } = useJSONSchemaForm();
  if (fields.length === 0) return null;
  return (
    <SettingsContainer aria-label="Variables">
      {/* One child of the card, so it takes the card's row padding; inside, rows repeat it with hairlines. */}
      <JSONSchemaForm.FieldList className="grid divide-y divide-separator *:py-3.25 *:first:pt-0 *:last:pb-0">
        {(field, _index, { parentPath, depth }) => (
          <PromptBlockVariableField key={field.id} field={field} parentPath={parentPath} depth={depth} />
        )}
      </JSONSchemaForm.FieldList>
    </SettingsContainer>
  );
}
