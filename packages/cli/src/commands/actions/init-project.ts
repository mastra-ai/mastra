import type { CLI_ORIGIN } from '../../analytics';
import { analytics } from '../../index';
import { init } from '../init/init';
import type { Editor } from '../init/mcp-docs-server-install';
import { checkAndInstallCoreDeps, checkForPkgJson, interactivePrompt } from '../init/utils';
import type { Component, LLMProvider } from '../init/utils';
import { getVersionTag, isGitInitialized } from '../utils';

const origin = process.env.MASTRA_ANALYTICS_ORIGIN as CLI_ORIGIN;

interface InitArgs {
  default?: boolean;
  dir?: string;
  components?: Component[];
  llm?: LLMProvider;
  llmApiKey?: string;
  example?: boolean;
  mcp?: Editor;
  observability?: boolean;
  observabilityProject?: string;
}

export const initProject = async (args: InitArgs) => {
  if (args.observability !== undefined) {
    analytics.trackEvent('cli_observability_selected', {
      command: 'init',
      enabled: args.observability,
      answer: args.observability ? 'yes' : 'no',
      selection_method: 'cli_args',
    });
  }

  await analytics.trackCommandExecution({
    command: 'init',
    args: {
      default: args.default,
      components: args.components,
      llm: args.llm,
      example: args.example,
      mcp: args.mcp,
      observability: args.observability,
    },
    execution: async () => {
      await checkForPkgJson();

      // Detect the version tag (e.g., 'beta', 'latest') from the running CLI
      const versionTag = await getVersionTag();
      const skipGitInit = await isGitInitialized({ cwd: process.cwd() });

      await checkAndInstallCoreDeps(Boolean(args?.example || args?.default), versionTag);

      if (!Object.keys(args).length) {
        const result = await interactivePrompt({
          options: {
            command: 'init',
            onObservabilitySelected: event => analytics.trackEvent('cli_observability_selected', event),
          },
          skip: { gitInit: skipGitInit },
        });
        await init({
          ...result,
          llmApiKey: result?.llmApiKey as string,
          components: ['agents', 'tools', 'workflows'],
          addExample: true,
          skills: result?.skills,
          mcpServer: result?.mcpServer,
          versionTag,
          observability: result?.observability,
          observabilityToken: result?.observabilityToken,
          observabilityOrgId: result?.observabilityOrgId,
          observabilityOrgName: result?.observabilityOrgName,
        });
        return;
      }

      if (args?.default) {
        await init({
          directory: 'src/',
          components: ['agents', 'tools', 'workflows'],
          llmProvider: 'openai',
          addExample: args.example !== false,
          mcpServer: args.mcp,
          versionTag,
          observability: args.observability,
          observabilityProject: args.observabilityProject,
        });
        return;
      }

      await init({
        directory: args.dir,
        components: args.components ? args.components : [],
        llmProvider: args.llm,
        addExample: args.example,
        llmApiKey: args.llmApiKey,
        mcpServer: args.mcp,
        versionTag,
        observability: args.observability,
        observabilityProject: args.observabilityProject,
      });
    },
    origin,
  });
};
