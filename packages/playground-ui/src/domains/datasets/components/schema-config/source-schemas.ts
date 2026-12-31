import type { JSONSchema7 } from 'json-schema';
import { AGENT_INPUT_SCHEMA, AGENT_OUTPUT_SCHEMA } from '../../utils/agent-schemas';
import {
  SCORER_AGENT_INPUT_SCHEMA,
  SCORER_CUSTOM_INPUT_SCHEMA,
  SCORER_OUTPUT_SCHEMA,
} from '../../utils/scorer-schemas';

/** The input and output schemas a source offers to import. */
export interface SourceSchemas {
  inputSchema?: JSONSchema7 | Record<string, unknown> | null;
  outputSchema?: JSONSchema7 | Record<string, unknown> | null;
}

/** Imports a source's schemas; `sourceKey` tells two sources apart. */
export type ImportSchemas = (sourceKey: string, schemas: SourceSchemas) => void;

/** Starts an import whose schemas arrive later: the import it returns keeps the edits made in the meantime. */
export type StartImport = () => ImportSchemas;

export const AGENT_SCHEMAS: SourceSchemas = { inputSchema: AGENT_INPUT_SCHEMA, outputSchema: AGENT_OUTPUT_SCHEMA };

export type ScorerTarget = 'agent' | 'custom';

export const scorerSchemas = (target: ScorerTarget): SourceSchemas => ({
  inputSchema: target === 'agent' ? SCORER_AGENT_INPUT_SCHEMA : SCORER_CUSTOM_INPUT_SCHEMA,
  outputSchema: SCORER_OUTPUT_SCHEMA,
});
