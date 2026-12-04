import type { GetWorkflowResponse } from '@mastra/client-js';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { SourceRow } from './source-row';
import type { SourceSchemas, StartImport } from './source-schemas';
import { Notice } from '@/ds/components/Notice';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';

export interface WorkflowSourceProps {
  importFrom: ReactNode;
  /** The workflows the host loaded. */
  workflows: Record<string, Pick<GetWorkflowResponse, 'name'>>;
  /** Loads a workflow's schemas once picked; the source shows its progress and failure. */
  onLoadWorkflowSchema: (workflowId: string) => Promise<SourceSchemas>;
  /** Starts the import when the load starts, so the edits made while it loads are kept. */
  onStartImport: StartImport;
  disabled: boolean;
}

/** Imports a workflow's schemas, loaded through the host once a workflow is picked. */
export function WorkflowSource({
  importFrom,
  workflows,
  onLoadWorkflowSchema,
  onStartImport,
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
    const importSchemas = onStartImport();
    try {
      const schemas = await onLoadWorkflowSchema(id);
      if (controller.signal.aborted) return;
      setLoad(undefined);
      importSchemas(`workflow:${id}`, schemas);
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
            <SelectTrigger aria-label="Workflow" aria-busy={load === 'loading' || undefined} size="sm" className="w-48">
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
          {/* The schemas fill the editors below once they arrive; until then the pick is busy. */}
          {load === 'loading' && <span role="status" aria-label="Loading schema" className="sr-only" />}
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
