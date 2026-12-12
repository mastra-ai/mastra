import { Error as ToolError } from '@opencode/plugin/promise/tool';
import type { Result } from '@opencode/plugin/promise/tool';

export { ToolError };
export type ToolResult = Result;

// Tools default to Code Mode, reachable only through `execute` (packages/schema/src/tool.ts, `Options.codemode`).
export const DIRECT_TOOL = { codemode: false } as const;

// OpenCode checks input against the schema before `execute`, so an `enum` miss never reaches it
// (`decode` in packages/core/src/tool/runtime.ts); other throws are wrapped (`settleError`, same file).
export function toolError(message: string, cause?: unknown): ToolError {
  return new ToolError(cause === undefined ? { message } : { message, error: cause });
}

// `FileContent` in packages/schema/src/tool.ts; a `data:` URI is not checked against every provider.
export function inlineFile(mime: string, base64: string): { type: 'file'; uri: string; mime: string } {
  return { type: 'file', uri: `data:${mime};base64,${base64}`, mime };
}
