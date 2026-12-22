import { WORKSPACE_TOOLS } from '@mastra/core/workspace';
import { describe, expect, it } from 'vitest';
import { createMastraCodeWorkspaceTools, FOREGROUND_DETACH_MS } from '../tool-availability.js';

const BACKGROUND_ELIGIBLE_WORKSPACE_TOOLS = [
  WORKSPACE_TOOLS.FILESYSTEM.READ_FILE,
  WORKSPACE_TOOLS.FILESYSTEM.LIST_FILES,
  WORKSPACE_TOOLS.FILESYSTEM.FILE_STAT,
  WORKSPACE_TOOLS.FILESYSTEM.GREP,
  WORKSPACE_TOOLS.LSP.LSP_INSPECT,
] as const;

const FOREGROUND_ONLY_WORKSPACE_TOOLS = [
  WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE,
  WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE,
  WORKSPACE_TOOLS.FILESYSTEM.DELETE,
  WORKSPACE_TOOLS.FILESYSTEM.MKDIR,
  WORKSPACE_TOOLS.FILESYSTEM.AST_EDIT,
  WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND,
  WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT,
  WORKSPACE_TOOLS.SANDBOX.KILL_PROCESS,
] as const;

describe('MastraCode workspace tool background policy', () => {
  it('keeps all workspace tools foreground-only by default', () => {
    const workspaceTools = createMastraCodeWorkspaceTools();
    for (const toolName of BACKGROUND_ELIGIBLE_WORKSPACE_TOOLS) {
      expect(workspaceTools[toolName]?.background).toBeUndefined();
    }
  });

  it('allows native background execution for side-effect-free workspace reads when enabled', () => {
    const workspaceTools = createMastraCodeWorkspaceTools(true);
    for (const toolName of BACKGROUND_ELIGIBLE_WORKSPACE_TOOLS) {
      expect(workspaceTools[toolName]?.background).toEqual({
        enabled: true,
        defaultDisposition: 'foreground',
      });
    }
  });

  it('keeps mutating, process, and stateful workspace tools foreground-only when enabled', () => {
    const workspaceTools = createMastraCodeWorkspaceTools(true);
    for (const toolName of FOREGROUND_ONLY_WORKSPACE_TOOLS) {
      expect(workspaceTools[toolName]?.background).toBeUndefined();
    }
  });
});

describe('MastraCode execute_command foreground detach', () => {
  it("leaves commands in the foreground by default, so a workflow step gets the command's output", () => {
    expect(
      createMastraCodeWorkspaceTools()[WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]?.foregroundDetachMs,
    ).toBeUndefined();
  });

  it('moves a command still running after 30s to the background when an agent workspace asks for it', () => {
    const tools = createMastraCodeWorkspaceTools(false, undefined, { foregroundDetachMs: FOREGROUND_DETACH_MS });
    expect(tools[WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]?.foregroundDetachMs).toBe(30_000);
    expect(tools[WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]?.requireDescription).toBe(true);
  });
});
