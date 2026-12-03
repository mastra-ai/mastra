import type { GetWorkflowResponse } from '@mastra/client-js';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { scorerSchemas } from './source-schemas';
import type { ImportSchemas, ScorerTarget, SourceSchemas } from './source-schemas';
import { Notice } from '@/ds/components/Notice';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { Txt } from '@/ds/components/Txt';

/** A source's row: the "Import from" field, the source's own controls, then a note under them. */
export function SourceRow({
  importFrom,
  controls,
  note,
}: {
  importFrom: ReactNode;
  controls?: ReactNode;
  note?: ReactNode;
}) {
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-end gap-2">
        {importFrom}
        {controls}
      </div>
      {note}
    </div>
  );
}

export interface WorkflowSourceProps {
  importFrom: ReactNode;
  /** The workflows the host loaded. */
  workflows: Record<string, Pick<GetWorkflowResponse, 'name'>>;
  /** Loads a workflow's schemas once picked; the source shows its progress and failure. */
  onLoadWorkflowSchema: (workflowId: string) => Promise<SourceSchemas>;
  onImport: ImportSchemas;
  disabled: boolean;
}

/** Imports a workflow's schemas, loaded through the host once a workflow is picked. */
export function WorkflowSource({
  importFrom,
  workflows,
  onLoadWorkflowSchema,
  onImport,
  disabled,
}: WorkflowSourceProps) {
  const [workflowId, setWorkflowId] = useState<string>();
  const [load, setLoad] = useState<'loading' | 'failed'>();
  // The load of the workflow picked last: picking another workflow, or leaving this source, drops its response.
  const latestLoad = useRef<AbortController>(undefined);
  useEffect(() => () => latestLoad.current?.abort(), []);

  const loadSchema = async (id: string) => {
    latestLoad.current?.abort();
    const controller = new AbortController();
    latestLoad.current = controller;
    setLoad('loading');
    try {
      const schemas = await onLoadWorkflowSchema(id);
      if (controller.signal.aborted) return;
      setLoad(undefined);
      onImport(`workflow:${id}`, schemas);
    } catch {
      if (!controller.signal.aborted) setLoad('failed');
    }
  };
  const options = Object.entries(workflows);

  return (
    <SourceRow
      importFrom={importFrom}
      controls={
        <>
          <Select
            value={workflowId ?? ''}
            onValueChange={id => {
              setWorkflowId(id);
              void loadSchema(id);
            }}
            disabled={disabled}
          >
            <SelectTrigger aria-label="Workflow" size="sm" className="w-48">
              <SelectValue placeholder="Select workflow" />
            </SelectTrigger>
            <SelectContent>
              {options.length === 0 ? (
                <SelectItem value="__empty__" disabled>
                  No workflows
                </SelectItem>
              ) : (
                options.map(([id, workflow]) => (
                  <SelectItem key={id} value={id}>
                    {workflow.name || id}
                  </SelectItem>
                ))
              )}
            </SelectContent>
          </Select>
          {load === 'loading' && (
            <Txt as="span" variant="caption" tone="muted">
              Loading schema...
            </Txt>
          )}
        </>
      }
      note={
        load === 'failed' && (
          <Notice variant="destructive" role="alert">
            <Notice.Message>Could not load the workflow schema.</Notice.Message>
          </Notice>
        )
      }
    />
  );
}

/** Imports the schemas a scorer calibrates against, for agent-type or custom scorers. Starts on agent-type ones. */
export function ScorerSource({
  importFrom,
  onImport,
  disabled,
}: {
  importFrom: ReactNode;
  onImport: ImportSchemas;
  disabled: boolean;
}) {
  const [target, setTarget] = useState<ScorerTarget>('agent');
  return (
    <SourceRow
      importFrom={importFrom}
      controls={
        <Select
          value={target}
          onValueChange={(next: ScorerTarget) => {
            setTarget(next);
            onImport(`scorer:${next}`, scorerSchemas(next));
          }}
          disabled={disabled}
        >
          <SelectTrigger aria-label="Scorer target type" size="sm" className="w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="agent">Agent</SelectItem>
            <SelectItem value="custom">Custom</SelectItem>
          </SelectContent>
        </Select>
      }
      note={
        <Txt variant="caption" tone="muted">
          {target === 'agent'
            ? 'For calibrating agent-type scorers'
            : 'For calibrating custom scorers (input/output as any)'}
        </Txt>
      }
    />
  );
}
