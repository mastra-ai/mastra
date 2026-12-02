'use client';
import type { GetWorkflowResponse } from '@mastra/client-js';
import type { JSONSchema7 } from 'json-schema';
import { useState } from 'react';
import { AGENT_INPUT_SCHEMA, AGENT_OUTPUT_SCHEMA } from '../utils/agent-schemas';
import { SCORER_AGENT_INPUT_SCHEMA, SCORER_CUSTOM_INPUT_SCHEMA, SCORER_OUTPUT_SCHEMA } from '../utils/scorer-schemas';
import { SchemaField } from './schema-settings/schema-field';
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Notice } from '@/ds/components/Notice';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { Txt } from '@/ds/components/Txt';
import { quietTextHover } from '@/ds/primitives/typography';
import { usePendingAction } from '@/hooks/use-pending-action';
import { cn } from '@/utils/cn';

type SourceType = 'custom' | 'agent' | 'workflow' | 'scorer';
type ScorerTargetType = 'agent' | 'custom';
type SchemaValue = Record<string, unknown> | null;

/** A dataset's schemas; `null` turns a schema off (the API clears it). */
export interface DatasetSchemas {
  inputSchema: SchemaValue;
  outputSchema: SchemaValue;
  requestContextSchema: SchemaValue;
}

/** The input and output schemas a source offers to import. */
export interface SourceSchemas {
  inputSchema?: JSONSchema7 | Record<string, unknown> | null;
  outputSchema?: JSONSchema7 | Record<string, unknown> | null;
}

export interface SchemaConfigSectionProps {
  value: DatasetSchemas;
  onChange: (schemas: DatasetSchemas) => void;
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

const scorerSchemas = (target: ScorerTargetType): SourceSchemas => ({
  inputSchema: target === 'agent' ? SCORER_AGENT_INPUT_SCHEMA : SCORER_CUSTOM_INPUT_SCHEMA,
  outputSchema: SCORER_OUTPUT_SCHEMA,
});

const AGENT_SCHEMAS: SourceSchemas = { inputSchema: AGENT_INPUT_SCHEMA, outputSchema: AGENT_OUTPUT_SCHEMA };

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
  const [sourceType, setSourceType] = useState<SourceType>('custom');
  const [selectedWorkflow, setSelectedWorkflow] = useState<string>();
  const [scorerTargetType, setScorerTargetType] = useState<ScorerTargetType>('agent');
  const [sourceSchemas, setSourceSchemas] = useState<SourceSchemas>({});
  // The source imported last: picking another one overwrites the enabled schemas, the first one only fills empty ones.
  const [importedSourceKey, setImportedSourceKey] = useState<string>();

  const importSchemas = (sourceKey: string, schemas: SourceSchemas) => {
    const overwrite = importedSourceKey !== undefined && importedSourceKey !== sourceKey;
    setImportedSourceKey(sourceKey);
    setSourceSchemas(schemas);
    const fills = (current: SchemaValue, next: SourceSchemas['inputSchema']) =>
      Boolean(next) && current !== null && (overwrite || isEmptyObjectSchema(current));
    const fillInput = fills(value.inputSchema, schemas.inputSchema);
    const fillOutput = fills(value.outputSchema, schemas.outputSchema);
    if (!fillInput && !fillOutput) return;
    onChange({
      ...value,
      inputSchema: fillInput ? toSchemaValue(schemas.inputSchema) : value.inputSchema,
      outputSchema: fillOutput ? toSchemaValue(schemas.outputSchema) : value.outputSchema,
    });
  };

  const workflowImport = usePendingAction(async (workflowId: string) => {
    importSchemas(`workflow:${workflowId}`, await onLoadWorkflowSchema(workflowId));
  });

  const handleSourceChange = (next: SourceType) => {
    setSourceType(next);
    setSelectedWorkflow(undefined);
    if (next === 'agent') importSchemas('agent', AGENT_SCHEMAS);
    else if (next === 'scorer') importSchemas(`scorer:${scorerTargetType}`, scorerSchemas(scorerTargetType));
    else setSourceSchemas({});
  };

  const handleWorkflowChange = (workflowId: string) => {
    setSelectedWorkflow(workflowId);
    void workflowImport.run(workflowId);
  };

  const handleScorerTargetChange = (next: ScorerTargetType) => {
    setScorerTargetType(next);
    importSchemas(`scorer:${next}`, scorerSchemas(next));
  };

  const isAutoPopulate = sourceType !== 'custom';
  const workflowOptions = Object.entries(workflows);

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

        <div className="grid gap-2">
          <div className="flex flex-wrap items-end gap-2">
            <Field className="w-40">
              <FieldLabel size="bigger">Import From</FieldLabel>
              <Select value={sourceType} onValueChange={handleSourceChange} disabled={disabled}>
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

            {sourceType === 'workflow' && (
              <Select value={selectedWorkflow ?? ''} onValueChange={handleWorkflowChange} disabled={disabled}>
                <SelectTrigger aria-label="Workflow" size="sm" className="w-48">
                  <SelectValue placeholder="Select workflow" />
                </SelectTrigger>
                <SelectContent>
                  {workflowOptions.length === 0 ? (
                    <SelectItem value="__empty__" disabled>
                      No workflows
                    </SelectItem>
                  ) : (
                    workflowOptions.map(([id, wf]) => (
                      <SelectItem key={id} value={id}>
                        {wf.name || id}
                      </SelectItem>
                    ))
                  )}
                </SelectContent>
              </Select>
            )}

            {sourceType === 'workflow' && workflowImport.isRunning && (
              <Txt as="span" variant="caption" tone="muted">
                Loading schema...
              </Txt>
            )}

            {sourceType === 'scorer' && (
              <Select value={scorerTargetType} onValueChange={handleScorerTargetChange} disabled={disabled}>
                <SelectTrigger aria-label="Scorer target type" size="sm" className="w-32">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="agent">Agent</SelectItem>
                  <SelectItem value="custom">Custom</SelectItem>
                </SelectContent>
              </Select>
            )}
          </div>

          {sourceType === 'workflow' && workflowImport.failed && (
            <Notice variant="destructive" role="alert">
              <Notice.Message>Could not load the workflow schema.</Notice.Message>
            </Notice>
          )}

          {sourceType === 'scorer' && (
            <Txt variant="caption" tone="muted">
              {scorerTargetType === 'agent'
                ? 'For calibrating agent-type scorers'
                : 'For calibrating custom scorers (input/output as any)'}
            </Txt>
          )}
        </div>

        <SchemaField
          label="Input Schema"
          value={value.inputSchema}
          onChange={inputSchema => onChange({ ...value, inputSchema })}
          sourceSchema={isAutoPopulate ? toSchemaValue(sourceSchemas.inputSchema) : undefined}
          autoPopulate={isAutoPopulate}
        />

        <SchemaField
          label="Ground Truth Schema"
          value={value.outputSchema}
          onChange={outputSchema => onChange({ ...value, outputSchema })}
          sourceSchema={isAutoPopulate ? toSchemaValue(sourceSchemas.outputSchema) : undefined}
          autoPopulate={isAutoPopulate}
        />

        <SchemaField
          label="Request Context Schema"
          value={value.requestContextSchema}
          onChange={requestContextSchema => onChange({ ...value, requestContextSchema })}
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
