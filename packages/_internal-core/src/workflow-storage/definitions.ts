// `any` where core has its own type, which this package can't import.
interface StoredWorkflowDefinition {
  id: string;
  description?: string;
  metadata?: Record<string, unknown>;
  inputSchema: unknown;
  outputSchema: unknown;
  stateSchema?: unknown;
  requestContextSchema?: unknown;
  graph: any;
  schedule?: any;
  status: any;
  source: any;
  authorId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const REQUIRED_JSON_COLUMNS = ['inputSchema', 'outputSchema', 'graph'] as const;
const OPTIONAL_JSON_COLUMNS = ['metadata', 'stateSchema', 'requestContextSchema', 'schedule'] as const;

/** The workflow definition of a row whose JSON columns are decoded. Empty optional columns are left out. */
export function toWorkflowDefinition(row: Record<string, any>): StoredWorkflowDefinition {
  const definition: StoredWorkflowDefinition = {
    id: row.id,
    inputSchema: row.inputSchema,
    outputSchema: row.outputSchema,
    graph: row.graph,
    status: row.status,
    source: row.source,
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  };
  for (const column of ['description', 'authorId', ...OPTIONAL_JSON_COLUMNS] as const) {
    if (row[column] != null) definition[column] = row[column];
  }
  return definition;
}

/**
 * The workflow definition of a row that holds JSON as text. Throws on JSON it can't read: a graph or schema left as a
 * string would only fail later, when the workflow is loaded.
 */
export function parseWorkflowDefinition(row: Record<string, any>): StoredWorkflowDefinition {
  const parsed = { ...row };
  for (const column of [...REQUIRED_JSON_COLUMNS, ...OPTIONAL_JSON_COLUMNS]) {
    if (typeof row[column] !== 'string') continue;
    try {
      parsed[column] = JSON.parse(row[column]);
    } catch {
      // Kept as it is: Mastra reports it and still loads the workflow, without a schedule.
      if (column === 'schedule') continue;
      throw new Error(`Workflow definition row "${row.id}" has malformed JSON in column "${column}".`);
    }
  }
  if (REQUIRED_JSON_COLUMNS.some(column => parsed[column] == null)) {
    throw new Error(`Workflow definition row "${row.id}" is missing required JSON columns.`);
  }
  return toWorkflowDefinition(parsed);
}

/** Throws when `input` lacks a field that a new workflow definition needs. `false` is a valid JSON Schema. */
export function assertNewWorkflowDefinition(input: {
  id: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  graph?: unknown;
}): void {
  for (const field of REQUIRED_JSON_COLUMNS) {
    if (input[field] == null) {
      throw new Error(`Cannot create workflow definition "${input.id}": ${field} is required.`);
    }
  }
}
