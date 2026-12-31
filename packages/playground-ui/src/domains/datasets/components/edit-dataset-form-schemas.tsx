'use client';

import { useEditDatasetForm } from './edit-dataset-form-context';
import type { SchemaConfigSectionProps } from './schema-config/schema-config-section';
import { SchemaConfigSection } from './schema-config/schema-config-section';

/** The dataset's schemas, importable from the workflows the host loaded. */
export function EditDatasetFormSchemas(props: Pick<SchemaConfigSectionProps, 'workflows' | 'onLoadWorkflowSchema'>) {
  const { state, dispatch, hasSchemas } = useEditDatasetForm();
  return (
    <SchemaConfigSection
      {...props}
      value={state.schemas}
      onChange={update => dispatch({ type: 'updateSchemas', update })}
      disabled={state.status === 'saving'}
      defaultOpen={hasSchemas}
    />
  );
}
