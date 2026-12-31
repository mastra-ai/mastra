import type {
  ListToolProviderConnectionsResponse,
  ListToolProviderToolkitsResponse,
  ListToolProvidersResponse,
} from '@mastra/client-js';

export const composioProviders: ListToolProvidersResponse = {
  providers: [{ id: 'composio', name: 'Composio', displayName: 'Composio' }],
};

export const composioToolkits: ListToolProviderToolkitsResponse = {
  data: [{ slug: 'gmail', name: 'Gmail' }],
};

export const adminConnections: ListToolProviderConnectionsResponse = {
  items: [
    { connectionId: 'conn_shared', status: 'active', authorId: 'shared', label: 'Shared' },
    { connectionId: 'conn_unknown', status: 'active', label: 'Unknown author' },
    { connectionId: 'conn_b', status: 'active', authorId: 'user_B', label: 'B' },
    {
      connectionId: 'conn_a',
      status: 'active',
      authorId: 'user_A',
      author: { id: 'user_A', name: 'Ada Lovelace', avatarUrl: 'https://img.example/ada.png' },
      label: 'A',
    },
  ],
};

export const sameNameOwnerConnections: ListToolProviderConnectionsResponse = {
  items: [
    {
      connectionId: 'conn_alex_1',
      status: 'active',
      authorId: 'user_1',
      author: { id: 'user_1', name: 'Alex Kim', email: 'alex.kim@example.com' },
      label: 'Alex 1',
    },
    {
      connectionId: 'conn_alex_2',
      status: 'active',
      authorId: 'user_2',
      author: { id: 'user_2', name: 'Alex Kim' },
      label: 'Alex 2',
    },
  ],
};
