import { applyDocumentTheme } from '@modelcontextprotocol/ext-apps';
import type { McpUiTheme } from '@modelcontextprotocol/ext-apps';

export function applyTheme(theme: McpUiTheme | undefined) {
  if (!theme) return;
  applyDocumentTheme(theme);
  document.documentElement.classList.toggle('light', theme === 'light');
}

/** A tool result's JSON: `structuredContent` when the tool declares an output schema, else its text block. */
export function readResult(result: {
  structuredContent?: unknown;
  content?: { type: string; text?: string }[];
}): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = result.content?.find(block => block.type === 'text')?.text;
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
