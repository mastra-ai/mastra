'use client';
import type { GetWorkflowResponse } from '@mastra/client-js';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { LoadRetryNotice } from '../load-retry-notice';
import { SchemaField } from '../schema-settings/schema-field';
import { ScorerSource, SourceRow, WorkflowSource } from './schema-sources';
import { AGENT_SCHEMAS, scorerSchemas } from './source-schemas';
import type { ImportSchemas, SourceSchemas } from './source-schemas';
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Notice } from '@/ds/components/Notice';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { quietTextHover } from '@/ds/primitives/typography';
import { cn } from '@/utils/cn';

type SourceType = 'custom' | 'agent' | 'workflow' | 'scorer';
type SchemaValue = Record<string, unknown> | null;

/** A dataset's schemas; `null` turns a schema off (the API clears it). */
export interface DatasetSchemas {
  inputSchema: SchemaValue;
  outputSchema: SchemaValue;
  requestContextSchema: SchemaValue;
}

export type { SourceSchemas };

export interface SchemaConfigSectionProps {
  value: DatasetSchemas;
  /**
   * Applies an update to the schemas as they are when it runs, like a state updater: an import that resolves
   * later merges into the user's latest edits.
   */
  onChange: (update: (schemas: DatasetSchemas) => DatasetSchemas) => void;
  /** The workflows the host loaded, offered as an import source. */
  workflows: Record<string, Pick<GetWorkflowResponse, 'name'>>;
  /** Loads a workflow's schemas once the user picks it; the section shows its progress and failure. */
  onLoadWorkflowSchema: (workflowId: string) => Promise<SourceSchemas>;
  disabled?: boolean;
  defaultOpen?: boolean;
}

const SECTION_TITLE = 'Schema Configuration (Optional)';

const isEmptyObjectSchema = (schema: SchemaValue) =>
  schema !== null && schema.type === 'object' && Object.keys(schema.properties ?? {}).length === 0;

const toSchemaValue = (schema: SourceSchemas['inputSchema']): SchemaValue => {
  if (!schema || typeof schema !== 'object') return null;
  return { ...schema };
};

/**
 * The schemas once a source's schemas are imported into them. The first import fills only the enabled empty
 * schemas; an import from another source overwrites the enabled ones. Disabled schemas stay off.
 */
function withImportedSchemas(current: DatasetSchemas, imported: SourceSchemas, overwrite: boolean): DatasetSchemas {
  const fills = (schema: SchemaValue, next: SourceSchemas['inputSchema']) =>
    Boolean(next) && schema !== null && (overwrite || isEmptyObjectSchema(schema));
  const fillInput = fills(current.inputSchema, imported.inputSchema);
  const fillOutput = fills(current.outputSchema, imported.outputSchema);
  if (!fillInput && !fillOutput) return current;
  return {
    ...current,
    inputSchema: fillInput ? toSchemaValue(imported.inputSchema) : current.inputSchema,
    outputSchema: fillOutput ? toSchemaValue(imported.outputSchema) : current.outputSchema,
  };
}

function SectionTrigger({ disabled }: { disabled?: boolean }) {
  return (
    <CollapsibleTrigger
      disabled={disabled}
      className={cn(quietTextHover, 'flex w-full items-center gap-2 py-2', 'text-subheading')}
    >
      <DisclosureChevron direction="right" className="size-4" />
      {SECTION_TITLE}
    </CollapsibleTrigger>
  );
}

interface SourcePickerProps extends Pick<SchemaConfigSectionProps, 'workflows' | 'onLoadWorkflowSchema'> {
  source: SourceType;
  importFrom: ReactNode;
  onImport: ImportSchemas;
  disabled: boolean;
}

/** The controls of the picked source: a workflow to load, a scorer target, or none. */
function SourcePicker({ source, importFrom, workflows, onLoadWorkflowSchema, onImport, disabled }: SourcePickerProps) {
  if (source === 'workflow') {
    return (
      <WorkflowSource
        importFrom={importFrom}
        workflows={workflows}
        onLoadWorkflowSchema={onLoadWorkflowSchema}
        onImport={onImport}
        disabled={disabled}
      />
    );
  }
  if (source === 'scorer') return <ScorerSource importFrom={importFrom} onImport={onImport} disabled={disabled} />;
  return <SourceRow importFrom={importFrom} />;
}

/**
 * Collapsible section for configuring dataset schemas. Importing from an agent or a scorer fills the enabled
 * schemas right away; importing from a workflow asks the host for that workflow's schemas.
 */
export function SchemaConfigSection({
  value,
  onChange,
  workflows,
  onLoadWorkflowSchema,
  disabled = false,
  defaultOpen = false,
}: SchemaConfigSectionProps) {
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const [source, setSource] = useState<SourceType>('custom');
  const [sourceSchemas, setSourceSchemas] = useState<SourceSchemas>({});
  // The source imported last: picking another one overwrites the enabled schemas, the first one only fills empty ones.
  const [importedSourceKey, setImportedSourceKey] = useState<string>();

  const importSchemas: ImportSchemas = (sourceKey, schemas) => {
    const overwrite = importedSourceKey !== undefined && importedSourceKey !== sourceKey;
    setImportedSourceKey(sourceKey);
    setSourceSchemas(schemas);
    onChange(current => withImportedSchemas(current, schemas, overwrite));
  };

  const pickSource = (next: SourceType) => {
    setSource(next);
    setSourceSchemas({});
    // Agents and scorers import right away; a workflow waits for one to be picked.
    if (next === 'agent') importSchemas('agent', AGENT_SCHEMAS);
    if (next === 'scorer') importSchemas('scorer:agent', scorerSchemas('agent'));
  };

  const importFrom = (
    <Field className="w-40">
      <FieldLabel size="bigger">Import From</FieldLabel>
      <Select value={source} onValueChange={pickSource} disabled={disabled}>
        <SelectTrigger aria-label="Import from" size="sm" className="w-40">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="custom">Custom</SelectItem>
          <SelectItem value="agent">Agent</SelectItem>
          <SelectItem value="workflow">Workflow</SelectItem>
          <SelectItem value="scorer">Scorer</SelectItem>
        </SelectContent>
      </Select>
    </Field>
  );
  // A custom source writes its schemas by hand; the others offer theirs to import.
  const offered = source === 'custom' ? undefined : sourceSchemas;

  return (
    <Collapsible open={isOpen} onOpenChange={setIsOpen}>
      <SectionTrigger />

      <CollapsibleContent className="space-y-4 pt-4">
        <Notice variant="info" title="JSON Schema Format">
          <Notice.Message>
            Schemas use{' '}
            <a
              href="https://json-schema.org/"
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-info-indicator"
            >
              JSON Schema
            </a>{' '}
            for validation and type checking.
          </Notice.Message>
        </Notice>

        <SourcePicker
          source={source}
          importFrom={importFrom}
          workflows={workflows}
          onLoadWorkflowSchema={onLoadWorkflowSchema}
          onImport={importSchemas}
          disabled={disabled}
        />

        <SchemaField
          label="Input Schema"
          value={value.inputSchema}
          onChange={inputSchema => onChange(current => ({ ...current, inputSchema }))}
          sourceSchema={offered && toSchemaValue(offered.inputSchema)}
          autoPopulate={offered !== undefined}
        />

        <SchemaField
          label="Ground Truth Schema"
          value={value.outputSchema}
          onChange={outputSchema => onChange(current => ({ ...current, outputSchema }))}
          sourceSchema={offered && toSchemaValue(offered.outputSchema)}
          autoPopulate={offered !== undefined}
        />

        <SchemaField
          label="Request Context Schema"
          value={value.requestContextSchema}
          onChange={requestContextSchema => onChange(current => ({ ...current, requestContextSchema }))}
          autoPopulate={false}
        />
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The schema section while the host loads the workflows it can import from: collapsed and disabled. */
export function SchemaConfigSectionSkeleton() {
  return (
    <Collapsible open={false}>
      <SectionTrigger disabled />
    </Collapsible>
  );
}

export interface SchemaConfigSectionErrorProps {
  /** Loads the workflows again (e.g. the workflows query's `refetch`). */
  onRetry: () => void;
}

/** The schema section when the host could not load the workflows it can import from: collapsed, why, and a retry. */
export function SchemaConfigSectionError({ onRetry }: SchemaConfigSectionErrorProps) {
  return (
    <div className="space-y-2">
      <Collapsible open={false}>
        <SectionTrigger disabled />
      </Collapsible>
      <LoadRetryNotice message="Could not load the workflows to import schemas from." onRetry={onRetry} />
    </div>
  );
}
