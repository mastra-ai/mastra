import { existsSync } from 'node:fs';
import path from 'node:path';
import { analytics } from '../..';
import type { CLI_ORIGIN } from '../../analytics';
import { init } from '../init/init';
import { enableKnowledge } from '../init/knowledge';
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
  knowledge?: boolean;
  yes?: boolean;
}

export const initProject = async (args: InitArgs) => {
  if (args.knowledge) {
    analytics.trackEvent('cli_knowledge_selected', { command: 'init', enabled: true, selection_method: 'cli_args' });
  }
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

      // In a project that's already initialized, --knowledge only adds Knowledge.
      const mastraDir = path.join(process.cwd(), args.dir ?? 'src', 'mastra');
      if (args.knowledge && existsSync(mastraDir)) {
        // Projects from `mastra create` have agents/agent.ts; ones from `mastra init` have agents/weather-agent.ts.
        const agentFile = existsSync(path.join(mastraDir, 'agents', 'agent.ts')) ? 'agent.ts' : 'weather-agent.ts';
        const { outcome } = await enableKnowledge({ dirPath: mastraDir, versionTag, agentFile, yes: args.yes });
        analytics.trackEvent('cli_knowledge_outcome', { command: 'init', outcome });
        if (outcome === 'outdated') process.exitCode = 1;
        return;
      }

      const skipGitInit = await isGitInitialized({ cwd: process.cwd() });

      await checkAndInstallCoreDeps(Boolean(args?.example || args?.default), versionTag);

      // --yes only answers the --knowledge question, so on its own it still means an interactive init.
      if (!Object.keys(args).some(key => key !== 'yes')) {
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
          knowledge: args.knowledge,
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
        knowledge: args.knowledge,
      });
    },
    origin,
  });
};
