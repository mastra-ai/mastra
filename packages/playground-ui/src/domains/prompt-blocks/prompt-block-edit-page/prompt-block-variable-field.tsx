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
    <div className="py-2" style={{ paddingLeft: depth * 8 }}>
      <JSONSchemaForm.Field key={field.id} field={field} parentPath={parentPath} depth={depth}>
        <div className="space-y-2 px-2">
          <div className="flex flex-row items-center gap-4">
            <JSONSchemaForm.FieldName labelIsHidden placeholder="Variable name" size="md" className="w-full" />

            <JSONSchemaForm.FieldType placeholder="Type" />
            <JSONSchemaForm.FieldOptional />
            <JSONSchemaForm.FieldNullable />
            <JSONSchemaForm.FieldRemove />
          </div>
        </div>

        <JSONSchemaForm.NestedFields className="pl-2">
          <JSONSchemaForm.FieldList>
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
