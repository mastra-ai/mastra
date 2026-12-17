import type { ReactNode } from 'react';
import { useState } from 'react';
import { SourceRow } from './source-row';
import type { ImportSchemas, ScorerTarget } from './source-schemas';
import { scorerSchemas } from './source-schemas';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { Txt } from '@/ds/components/Txt';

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
