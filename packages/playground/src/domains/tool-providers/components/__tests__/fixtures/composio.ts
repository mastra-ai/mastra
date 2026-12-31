import type {
  ListToolProvidersResponse,
  ListToolProviderToolkitsResponse,
  ListToolProviderToolsResponse,
} from '@mastra/client-js';

export const composioProvider: ListToolProvidersResponse = {
  providers: [{ id: 'composio', name: 'Composio', description: 'Connect your agent to external apps' }],
};

export const composioToolkits: ListToolProviderToolkitsResponse = {
  data: [{ slug: 'github', name: 'GitHub' }],
};

export const composioTools: ListToolProviderToolsResponse = {
  data: [
    {
      slug: 'GITHUB_CREATE_ISSUE',
      name: 'Create an issue',
      description: 'Opens an issue in a repository',
      toolkit: 'github',
    },
    {
      slug: 'GITHUB_LIST_PULL_REQUESTS',
      name: 'List pull requests',
      description: 'Lists the open pull requests of a repository',
      toolkit: 'github',
    },
  ],
};
