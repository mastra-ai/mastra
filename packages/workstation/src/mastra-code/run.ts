import { createWorkstationTools } from '@mastra/platform';
import type { MastraPlatform } from '@mastra/platform';
import type { MastraCodeLaunchContext } from './env.js';

const HOST_INSTRUCTIONS = `You run inside Mastra Workstation, beside the person's Mastra Platform project. Besides your
coding tools you have that project's Platform tools: read and change its managed agents, traces,
infrastructure, knowledge, memory and connections, delegate to its agents, and diagnose failing runs.`;

/**
 * Runs Mastra Code, the TUI, in this process for the Workstation that started it (`launch` comes from
 * `takeMastraCodeLaunch`). The project's Platform tools join Mastra Code's own, and its inference goes
 * to the Mastra Gateway the Workstation set up (`MASTRA_GATEWAY_URL` and `MASTRA_GATEWAY_API_KEY` in
 * the environment). Everything else is the person's own Mastra Code: settings, threads, skills,
 * plugins and approvals, which cover the Platform tools too. Resolves when Mastra Code exits.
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
  // Mastra Code reads its own command line, so it gets none of the launcher's, only `--new`: the latest
  // thread here is often open in a standalone Mastra Code already, and two sessions on one thread
  // would interleave. /threads resumes any of them.
  process.argv = [...process.argv.slice(0, 2), '--new'];
  const { runTui } = await loadMastraCode();
  await runTui({
    createMastraCode: {
      extraTools: tools,
      hostInstructions: `${HOST_INSTRUCTIONS}\n\n${instructions}`,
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
