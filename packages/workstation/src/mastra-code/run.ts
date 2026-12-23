import { createWorkstationTools } from '@mastra/platform';
import type { MastraPlatform } from '@mastra/platform';
import { useProjectThreads } from './env.js';
import type { MastraCodeLaunchContext } from './env.js';
import { operatorInstructions } from './operator.js';
import { PLATFORM_MCP_SERVER, startPlatformMcpRelay } from './platform-mcp.js';

const HOST_INSTRUCTIONS = `You run inside Mastra Workstation, beside the person's Mastra Platform project. Besides your
coding tools you have that project's Platform tools: read and change its managed agents, traces,
infrastructure, knowledge, memory and connections, delegate to its agents, and diagnose failing runs.`;

const platformMcpInstructions = (projectId: string) => `The \`${PLATFORM_MCP_SERVER}\` MCP server is the Platform's own,
signed in as this person. It adds what the tools above don't do: queries and aggregates over many traces and spans,
logs, score and metric analysis, dashboards, reading and writing Knowledge pages, and deploys. Its tools that take a
\`project\` argument want \`${projectId}\`, the open project.`;

/**
 * Runs Mastra Code, the TUI, in this process for the Workstation that started it (`launch` comes from
 * `takeMastraCodeLaunch`). The project's Platform tools join Mastra Code's own, and each thread is told
 * how to act as operator of the project's managed agents, with a snapshot of them from when it started.
 * Everything else is the person's own Mastra Code: models, settings, threads, skills, plugins and
 * approvals, which cover the Platform tools too. Its threads are kept per project. Resolves once Mastra Code is running; Mastra Code
 * ends the process when it exits.
 */
export async function runMastraCode(options: {
  platform: MastraPlatform;
  launch: MastraCodeLaunchContext;
}): Promise<void> {
  const { launch } = options;
  const project = options.platform.getProject(launch.projectId);
  // Mastra Code asks before each tool its permissions don't allow, so the tools' own guard lets them through.
  const { tools, instructions } = createWorkstationTools(project, {
    confirm: async () => true,
    ...(launch.resourceId ? { resourceId: launch.resourceId } : {}),
  });
  // Each project's threads are its own, apart from other projects' and a standalone Mastra Code's.
  useProjectThreads(launch.projectId);
  // Mastra Code reads its own command line, so it gets none of the launcher's, only `--new`: the
  // project's latest thread may be open in another Workstation, and two sessions on one thread
  // would interleave. /threads resumes any of them.
  process.argv = [...process.argv.slice(0, 2), '--new'];
  // The Platform's MCP server, through a relay that keeps the sign-in current. It replaces a
  // `mastra-platform` server of the person's own config, which would otherwise sign in separately.
  // It lives as long as this process: `runTui` returns once Mastra Code is running, and Mastra Code
  // ends the process when it exits.
  const relay = await startPlatformMcpRelay(project);
  const { runTui } = await loadMastraCode();
  await runTui({
    createMastraCode: {
      extraTools: tools,
      mcpServers: { [PLATFORM_MCP_SERVER]: { url: relay.url } },
      hostInstructions: operatorInstructions(
        project,
        launch.projectId,
        `${HOST_INSTRUCTIONS}\n\n${platformMcpInstructions(launch.projectId)}\n\n${instructions}`,
      ),
    },
  });
}

/** Raised when Mastra Code, an optional peer dependency of the Workstation, isn't installed. */
export class MastraCodeMissingError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(
      'Mastra Code is not installed. Install it beside the Workstation with `npm install mastracode`, then start again.',
      options,
    );
    this.name = 'MastraCodeMissingError';
  }
}

/**
 * Loads Mastra Code's TUI. It is an optional peer dependency, so projects that never open it don't
 * install it; a missing install becomes a MastraCodeMissingError, and any other failure is rethrown.
 */
export async function loadMastraCode(
  load: () => Promise<typeof import('mastracode/run-tui')> = () => import('mastracode/run-tui'),
): Promise<typeof import('mastracode/run-tui')> {
  try {
    return await load();
  } catch (error) {
    if (isMissingMastraCode(error)) throw new MastraCodeMissingError({ cause: error });
    throw error;
  }
}

function isMissingMastraCode(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') return false;
  // Only Mastra Code itself missing: a module missing inside an installed Mastra Code is a different fault.
  return /['"]mastracode(\/[^'"]*)?['"]/.test(error.message);
}
