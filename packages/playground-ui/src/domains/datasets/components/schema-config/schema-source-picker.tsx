'use client';

import type { ReactNode } from 'react';
import type { SchemaConfigSectionProps, SourceType } from './schema-config-section';
import { ScorerSource } from './scorer-source';
import { SourceRow } from './source-row';
import type { ImportSchemas, StartImport } from './source-schemas';
import { WorkflowSource } from './workflow-source';

export interface SchemaSourcePickerProps extends Pick<SchemaConfigSectionProps, 'workflows' | 'onLoadWorkflowSchema'> {
  source: SourceType;
  importFrom: ReactNode;
  onImport: ImportSchemas;
  onStartImport: StartImport;
  disabled: boolean;
}

/** The controls of the picked source: a workflow to load, a scorer target, or none. */
export function SchemaSourcePicker({
  source,
  importFrom,
  workflows,
  onLoadWorkflowSchema,
  onImport,
  onStartImport,
  disabled,
}: SchemaSourcePickerProps) {
  if (source === 'workflow') {
    return (
      <WorkflowSource
        importFrom={importFrom}
        workflows={workflows}
        onLoadWorkflowSchema={onLoadWorkflowSchema}
        onStartImport={onStartImport}
        disabled={disabled}
      />
    );
  }
  if (source === 'scorer') return <ScorerSource importFrom={importFrom} onImport={onImport} disabled={disabled} />;
  return <SourceRow importFrom={importFrom} />;
}
