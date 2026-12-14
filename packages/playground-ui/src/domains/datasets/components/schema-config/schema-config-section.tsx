'use client';
import type { GetWorkflowResponse } from '@mastra/client-js';
import { useState } from 'react';
import { SchemaField } from '../schema-settings/schema-field';
import { SchemaConfigSectionTrigger } from './schema-config-section-trigger';
import { SchemaSourcePicker } from './schema-source-picker';
import { AGENT_SCHEMAS, scorerSchemas } from './source-schemas';
import type { SourceSchemas, StartImport } from './source-schemas';
import { Collapsible, CollapsibleContent } from '@/ds/components/Collapsible';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Notice } from '@/ds/components/Notice';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';

export type SourceType = 'custom' | 'agent' | 'workflow' | 'scorer';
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

const isEmptyObjectSchema = (schema: SchemaValue) =>
  schema !== null && schema.type === 'object' && Object.keys(schema.properties ?? {}).length === 0;

const toSchemaValue = (schema: SourceSchemas['inputSchema']): SchemaValue => {
  if (!schema || typeof schema !== 'object') return null;
  return { ...schema };
};

const isSameSchema = (a: SchemaValue, b: SchemaValue) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * The schemas once a source's schemas are imported into them. The first import fills only the enabled empty
 * schemas; an import from another source overwrites the enabled ones. Disabled schemas stay off, and so does
 * a schema edited since the import started (`base` holds the schemas as they were then).
 */
function withImportedSchemas(
  current: DatasetSchemas,
  imported: SourceSchemas,
  { overwrite, base }: { overwrite: boolean; base: DatasetSchemas },
): DatasetSchemas {
  const fills = (schema: SchemaValue, baseSchema: SchemaValue, next: SourceSchemas['inputSchema']) =>
    Boolean(next) && schema !== null && isSameSchema(schema, baseSchema) && (overwrite || isEmptyObjectSchema(schema));
  const fillInput = fills(current.inputSchema, base.inputSchema, imported.inputSchema);
  const fillOutput = fills(current.outputSchema, base.outputSchema, imported.outputSchema);
  if (!fillInput && !fillOutput) return current;
  return {
    ...current,
    inputSchema: fillInput ? toSchemaValue(imported.inputSchema) : current.inputSchema,
    outputSchema: fillOutput ? toSchemaValue(imported.outputSchema) : current.outputSchema,
  };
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

  // `base` holds the schemas when the import started: the fields edited since then keep the edits.
  const importSchemas = (sourceKey: string, schemas: SourceSchemas, base: DatasetSchemas = value) => {
    const overwrite = importedSourceKey !== undefined && importedSourceKey !== sourceKey;
    setImportedSourceKey(sourceKey);
    setSourceSchemas(schemas);
    onChange(current => withImportedSchemas(current, schemas, { overwrite, base }));
  };
  const startImport: StartImport = () => {
    const base = value;
    return (sourceKey, schemas) => importSchemas(sourceKey, schemas, base);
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
      <SchemaConfigSectionTrigger />

      <CollapsibleContent gap="blocks">
        <div className="flex flex-col gap-4">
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

          <SchemaSourcePicker
            source={source}
            importFrom={importFrom}
            workflows={workflows}
            onLoadWorkflowSchema={onLoadWorkflowSchema}
            onImport={importSchemas}
            onStartImport={startImport}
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
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
