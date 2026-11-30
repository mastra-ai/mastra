import { JSONSchemaForm } from '@/ds/components/JSONSchemaForm';
import type { SchemaField } from '@/ds/components/JSONSchemaForm';

export function PromptBlockVariableField({
  field,
  parentPath,
  depth,
}: {
  field: SchemaField;
  parentPath: string[];
  depth: number;
}) {
  return (
    <div style={{ paddingLeft: depth * 8 }}>
      <JSONSchemaForm.Field key={field.id} field={field} parentPath={parentPath} depth={depth}>
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <JSONSchemaForm.FieldName labelIsHidden placeholder="Variable name" size="md" className="min-w-0 flex-1" />
            <JSONSchemaForm.FieldType placeholder="Type" />
            <JSONSchemaForm.FieldRemove variant="ghost" tooltip="Remove variable" aria-label="Remove variable" />
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <JSONSchemaForm.FieldOptional />
            <JSONSchemaForm.FieldNullable />
          </div>
        </div>

        <JSONSchemaForm.NestedFields className="pl-2">
          <JSONSchemaForm.FieldList className="mt-3 flex flex-col gap-3">
            {(nestedField, _idx, nestedContext) => (
              <PromptBlockVariableField
                key={nestedField.id}
                field={nestedField}
                parentPath={nestedContext.parentPath}
                depth={nestedContext.depth}
              />
            )}
          </JSONSchemaForm.FieldList>
          <JSONSchemaForm.AddField className="mt-2" size="sm">
            Add nested variable
          </JSONSchemaForm.AddField>
        </JSONSchemaForm.NestedFields>
      </JSONSchemaForm.Field>
    </div>
  );
}
