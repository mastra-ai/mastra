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
  const { runTui } = await import('mastracode/run-tui');
  await runTui({
    createMastraCode: {
      extraTools: tools,
      hostInstructions: `${HOST_INSTRUCTIONS}\n\n${instructions}`,
    },
  });
}
