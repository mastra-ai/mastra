import { FACTORY_TOOL_ANNOTATIONS } from '../tools/annotations.js';

/**
 * Tools an MCP client never gets. `factory_message_origin` answers the session
 * that started this one; a connector session is started by a person, not a session.
 */
export const EXCLUDED_MCP_TOOLS: ReadonlySet<string> = new Set(['factory_message_origin']);

export interface FactoryMcpToolInfo {
  name: string;
  title: string;
  readOnly: boolean;
}

/** The tools the MCP endpoint can expose to a writer, for the web UI's setup page. */
export function factoryMcpToolCatalog(): FactoryMcpToolInfo[] {
  return Object.entries(FACTORY_TOOL_ANNOTATIONS)
    .filter(([name]) => !EXCLUDED_MCP_TOOLS.has(name))
    .map(([name, annotations]) => ({
      name,
      title: annotations.title ?? name,
      readOnly: annotations.readOnlyHint === true,
    }));
}
