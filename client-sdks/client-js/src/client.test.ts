import { describe, expect, beforeEach, it, vi } from 'vitest';
import { MastraClient } from './client';

// Mock fetch globally
global.fetch = vi.fn();

describe('MastraClient', () => {
  describe('Route Prefix Configuration', () => {
    const mockFetchResponse = () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
    };

    it('should use custom apiPrefix when provided', async () => {
      mockFetchResponse();

      const client = new MastraClient({
        baseUrl: 'http://localhost:3000',
        apiPrefix: '/mastra', // Custom prefix instead of default /api
      });

      await client.listAgents();

      // Should call /mastra/agents, NOT /api/agents
      expect(global.fetch).toHaveBeenCalledWith('http://localhost:3000/mastra/agents', expect.any(Object));
    });

    it('should default to /api apiPrefix for backward compatibility', async () => {
      mockFetchResponse();

      const client = new MastraClient({
        baseUrl: 'http://localhost:3000',
        // No apiPrefix specified - should default to /api
      });

      await client.listAgents();

      // Should default to /api/agents
      expect(global.fetch).toHaveBeenCalledWith('http://localhost:3000/api/agents', expect.any(Object));
    });

    it('should use custom apiPrefix for all API endpoints', async () => {
      const client = new MastraClient({
        baseUrl: 'http://localhost:3000',
        apiPrefix: '/v2',
      });

      // Test listTools
      mockFetchResponse();
      await client.listTools();
      expect(global.fetch).toHaveBeenLastCalledWith('http://localhost:3000/v2/tools', expect.any(Object));

      // Test listWorkflows
      mockFetchResponse();
      await client.listWorkflows();
      expect(global.fetch).toHaveBeenLastCalledWith('http://localhost:3000/v2/workflows', expect.any(Object));

      // Test listProcessors
      mockFetchResponse();
      await client.listProcessors();
      expect(global.fetch).toHaveBeenLastCalledWith('http://localhost:3000/v2/processors', expect.any(Object));

      // Test listScorers
      mockFetchResponse();
      await client.listScorers();
      expect(global.fetch).toHaveBeenLastCalledWith('http://localhost:3000/v2/scores/scorers', expect.any(Object));

      // Test getMcpServers
      mockFetchResponse();
      await client.getMcpServers();
      expect(global.fetch).toHaveBeenLastCalledWith('http://localhost:3000/v2/mcp/v0/servers', expect.any(Object));
    });

    it('should handle apiPrefix with trailing slash correctly', async () => {
      mockFetchResponse();

      const client = new MastraClient({
        baseUrl: 'http://localhost:3000',
        apiPrefix: '/mastra/', // Trailing slash should be normalized
      });

      await client.listAgents();

      // Should normalize and call /mastra/agents (not /mastra//agents)
      expect(global.fetch).toHaveBeenCalledWith('http://localhost:3000/mastra/agents', expect.any(Object));
    });

    it('should handle apiPrefix without leading slash', async () => {
      mockFetchResponse();

      const client = new MastraClient({
        baseUrl: 'http://localhost:3000',
        apiPrefix: 'mastra', // No leading slash should be normalized
      });

      await client.listAgents();

      // Should normalize and call /mastra/agents
      expect(global.fetch).toHaveBeenCalledWith('http://localhost:3000/mastra/agents', expect.any(Object));
    });

    it('should handle empty string apiPrefix', async () => {
      mockFetchResponse();

      const client = new MastraClient({
        baseUrl: 'http://localhost:3000',
        apiPrefix: '', // Empty string should result in no prefix
      });

      await client.listAgents();

      // Should call /agents directly with no prefix
      expect(global.fetch).toHaveBeenCalledWith('http://localhost:3000/agents', expect.any(Object));
    });

    it('should handle baseUrl with trailing slash combined with apiPrefix', async () => {
      mockFetchResponse();

      const client = new MastraClient({
        baseUrl: 'http://localhost:3000/', // Trailing slash
        apiPrefix: '/mastra',
      });

      await client.listAgents();

      // Should not create double slash
      expect(global.fetch).toHaveBeenCalledWith('http://localhost:3000/mastra/agents', expect.any(Object));
    });

    it('should throw error for path traversal in apiPrefix', async () => {
      expect(
        () =>
          new MastraClient({
            baseUrl: 'http://localhost:3000',
            apiPrefix: '../mastra', // Path traversal should be disallowed
          }),
      ).toThrow(/cannot contain/);
    });
  });

  let client: MastraClient;
  const clientOptions = {
    baseUrl: 'http://localhost:4111',
    headers: {
      Authorization: 'Bearer test-key',
      'x-mastra-client-type': 'js',
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    client = new MastraClient(clientOptions);
  });

  describe('agent list and details URLs', () => {
    const okResponse = () =>
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );

    it('reads the light list from /agents/list/light', async () => {
      okResponse();
      const client = new MastraClient({ baseUrl: 'http://localhost:3000' });

      await client.listAgentsLight();

      expect(global.fetch).toHaveBeenLastCalledWith('http://localhost:3000/api/agents/list/light', expect.any(Object));
    });

    it("reads the details of agents named 'light' and 'list' from GET /agents/:agentId", async () => {
      const client = new MastraClient({ baseUrl: 'http://localhost:3000' });

      okResponse();
      await client.getAgent('light').details();
      expect(global.fetch).toHaveBeenLastCalledWith('http://localhost:3000/api/agents/light', expect.any(Object));

      okResponse();
      await client.getAgent('list').details();
      expect(global.fetch).toHaveBeenLastCalledWith('http://localhost:3000/api/agents/list', expect.any(Object));
    });
  });

  describe('Client Error Handling', () => {
    it('should retry failed requests', async () => {
      // Mock first two calls to fail, third to succeed
      (global.fetch as any)
        .mockRejectedValueOnce(new Error('Network error'))
        .mockRejectedValueOnce(new Error('Network error'))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );

      const result = await client.request('/test-endpoint');
      expect(result).toEqual({ success: true });
      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('should throw error after max retries', async () => {
      (global.fetch as any).mockRejectedValue(new Error('Network error'));

      await expect(client.request('/test-endpoint')).rejects.toThrow('Network error');

      expect(global.fetch).toHaveBeenCalledTimes(4);
    });
  });

  describe('Client Configuration', () => {
    it('should handle custom retry configuration', async () => {
      const customClient = new MastraClient({
        baseUrl: 'http://localhost:4111',
        retries: 2,
        backoffMs: 100,
        maxBackoffMs: 1000,
        headers: { 'Custom-Header': 'value' },
        credentials: 'same-origin',
      });

      (global.fetch as any)
        .mockRejectedValueOnce(new Error('Network error'))
        .mockRejectedValueOnce(new Error('Network error'))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );

      const result = await customClient.request('/test');
      expect(result).toEqual({ success: true });
      expect(global.fetch).toHaveBeenCalledTimes(3);
      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/test',
        expect.objectContaining({
          headers: expect.objectContaining({
            'Custom-Header': 'value',
          }),
          credentials: 'same-origin',
        }),
      );

      // ensure custom headers and credentials are overridable per request
      const result2 = await customClient.request('/test', {
        headers: { 'Custom-Header': 'new-value' },
        credentials: 'include',
      });
      expect(result2).toEqual({ success: true });
      expect(global.fetch).toHaveBeenCalledTimes(4);
      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/test',
        expect.objectContaining({
          headers: expect.objectContaining({
            'Custom-Header': 'new-value',
          }),
          credentials: 'include',
        }),
      );
    });

    it('should use custom fetch function when provided', async () => {
      // Arrange: Create a custom fetch that tracks usage
      let customFetchCalled = false;
      const customFetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit): Promise<Response> => {
        customFetchCalled = true;
        return new Response(JSON.stringify({ customFetchUsed: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const customClient = new MastraClient({
        baseUrl: 'http://localhost:4111',
        fetch: customFetch,
      });

      // Act: Make request
      const result = await customClient.request('/test');

      // Assert: Verify custom fetch was used instead of global fetch
      expect(customFetchCalled).toBe(true);
      expect(customFetch).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ customFetchUsed: true });
      // Verify global fetch was NOT called
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('Integration Tests', () => {
    it('should be imported from client module', async () => {
      const { MastraClient } = await import('./client');
      const client = new MastraClient({
        baseUrl: 'http://localhost:4111',
        headers: {
          Authorization: 'Bearer test-key',
          'x-mastra-client-type': 'js',
        },
      });

      // Basic smoke test to ensure client initializes correctly
      expect(client).toBeDefined();
      expect(client.getAgent).toBeDefined();
      expect(client.getTool).toBeDefined();
      expect(client.getVector).toBeDefined();
      expect(client.getWorkflow).toBeDefined();
    });
  });

  describe('Working Memory', () => {
    const mockFetchResponse = (data: any) => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
    };

    describe('getWorkingMemory', () => {
      it('should retrieve working memory for a thread', async () => {
        const mockResponse = {
          workingMemory: '# User Profile\n- Name: John',
          source: 'thread',
          workingMemoryTemplate: null,
          threadExists: true,
        };

        mockFetchResponse(mockResponse);

        const result = await client.getWorkingMemory({
          agentId: 'agent-1',
          threadId: 'thread-1',
        });

        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:4111/api/memory/threads/thread-1/working-memory?agentId=agent-1&resourceId=undefined',
          expect.objectContaining({
            headers: expect.objectContaining({
              Authorization: 'Bearer test-key',
            }),
          }),
        );
        expect(result).toEqual(mockResponse);
      });

      it('should retrieve working memory with resourceId for resource-scoped memory', async () => {
        const mockResponse = {
          workingMemory: '# User Profile\n- Name: Jane',
          source: 'resource',
          workingMemoryTemplate: { format: 'markdown', content: '# User Profile' },
          threadExists: true,
        };

        mockFetchResponse(mockResponse);

        const result = await client.getWorkingMemory({
          agentId: 'agent-1',
          threadId: 'thread-1',
          resourceId: 'user-123',
        });

        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:4111/api/memory/threads/thread-1/working-memory?agentId=agent-1&resourceId=user-123',
          expect.objectContaining({
            headers: expect.objectContaining({
              Authorization: 'Bearer test-key',
            }),
          }),
        );
        expect(result).toEqual(mockResponse);
      });

      it('should return null working memory when thread has no memory', async () => {
        const mockResponse = {
          workingMemory: null,
          source: 'thread',
          workingMemoryTemplate: null,
          threadExists: true,
        };

        mockFetchResponse(mockResponse);

        const result = await client.getWorkingMemory({
          agentId: 'agent-1',
          threadId: 'thread-1',
        });

        expect(result.workingMemory).toBeNull();
      });
    });

    describe('updateWorkingMemory', () => {
      it('should update working memory for a thread', async () => {
        const mockResponse = { success: true };

        mockFetchResponse(mockResponse);

        const result = await client.updateWorkingMemory({
          agentId: 'agent-1',
          threadId: 'thread-1',
          workingMemory: '# User Profile\n- Name: John\n- Location: NYC',
        });

        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:4111/api/memory/threads/thread-1/working-memory?agentId=agent-1',
          expect.objectContaining({
            method: 'POST',
            headers: expect.objectContaining({
              Authorization: 'Bearer test-key',
              'content-type': 'application/json',
            }),
            body: JSON.stringify({
              workingMemory: '# User Profile\n- Name: John\n- Location: NYC',
              resourceId: undefined,
            }),
          }),
        );
        expect(result).toEqual(mockResponse);
      });

      it('should update working memory with resourceId for resource-scoped memory', async () => {
        const mockResponse = { success: true };

        mockFetchResponse(mockResponse);

        const result = await client.updateWorkingMemory({
          agentId: 'agent-1',
          threadId: 'thread-1',
          workingMemory: '# User Profile\n- Name: Jane',
          resourceId: 'user-456',
        });

        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:4111/api/memory/threads/thread-1/working-memory?agentId=agent-1',
          expect.objectContaining({
            method: 'POST',
            headers: expect.objectContaining({
              Authorization: 'Bearer test-key',
              'content-type': 'application/json',
            }),
            body: JSON.stringify({
              workingMemory: '# User Profile\n- Name: Jane',
              resourceId: 'user-456',
            }),
          }),
        );
        expect(result).toEqual(mockResponse);
      });

      it('should handle update errors', async () => {
        (global.fetch as any).mockResolvedValueOnce({
          ok: false,
          status: 404,
          statusText: 'Not Found',
          headers: {
            get: () => 'application/json',
          },
          json: async () => ({ message: 'Thread not found' }),
        });

        await expect(
          client.updateWorkingMemory({
            agentId: 'agent-1',
            threadId: 'nonexistent-thread',
            workingMemory: 'test',
          }),
        ).rejects.toThrow();
      });
    });
  });

  describe('Memory Thread Operations without agentId', () => {
    describe('listMemoryThreads', () => {
      it('should list threads with agentId', async () => {
        const mockThreads = {
          threads: [{ id: 'thread-1', title: 'Test' }],
        };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockThreads), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const result = await client.listMemoryThreads({
          agentId: 'agent-1',
          resourceId: 'resource-1',
        });

        // Note: URL includes both resourceId and resourceid (lowercase) for backwards compatibility
        expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/memory/threads?'), expect.any(Object));
        expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('agentId=agent-1'), expect.any(Object));
        expect(result).toEqual(mockThreads);
      });

      it('should list threads without agentId (storage fallback)', async () => {
        const mockThreads = {
          threads: [{ id: 'thread-1', title: 'Test' }],
        };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockThreads), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const result = await client.listMemoryThreads({
          resourceId: 'resource-1',
        });

        // URL should NOT include agentId when not provided
        const fetchCall = (global.fetch as any).mock.calls[0][0];
        expect(fetchCall).toContain('/api/memory/threads?');
        expect(fetchCall).toContain('resourceId=resource-1');
        expect(fetchCall).not.toContain('agentId=');
        expect(result).toEqual(mockThreads);
      });

      it('should list all threads without resourceId filter', async () => {
        const mockThreads = {
          threads: [
            { id: 'thread-1', title: 'Test 1' },
            { id: 'thread-2', title: 'Test 2' },
          ],
          total: 2,
          page: 0,
          perPage: 100,
          hasMore: false,
        };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockThreads), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const result = await client.listMemoryThreads();

        const fetchCall = (global.fetch as any).mock.calls[0][0];
        expect(fetchCall).toBe('http://localhost:4111/api/memory/threads');
        expect(fetchCall).not.toContain('resourceId=');
        expect(result).toEqual(mockThreads);
      });

      it('should list threads with metadata filter', async () => {
        const mockThreads = {
          threads: [{ id: 'thread-1', title: 'Support Thread' }],
          total: 1,
          page: 0,
          perPage: 100,
          hasMore: false,
        };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockThreads), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const result = await client.listMemoryThreads({
          metadata: { category: 'support', priority: 'high' },
        });

        const fetchCall = (global.fetch as any).mock.calls[0][0];
        expect(fetchCall).toContain('/api/memory/threads?');
        expect(fetchCall).toContain('metadata=');
        expect(fetchCall).toContain(encodeURIComponent(JSON.stringify({ category: 'support', priority: 'high' })));
        expect(result).toEqual(mockThreads);
      });

      it('should list threads with both resourceId and metadata filter', async () => {
        const mockThreads = {
          threads: [{ id: 'thread-1', title: 'Test' }],
          total: 1,
          page: 0,
          perPage: 100,
          hasMore: false,
        };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockThreads), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const result = await client.listMemoryThreads({
          resourceId: 'user-123',
          metadata: { status: 'active' },
        });

        const fetchCall = (global.fetch as any).mock.calls[0][0];
        expect(fetchCall).toContain('resourceId=user-123');
        expect(fetchCall).toContain('metadata=');
        expect(result).toEqual(mockThreads);
      });
    });

    describe('getMemoryThread', () => {
      it('should get thread with agentId', async () => {
        const mockThread = { id: 'thread-1', title: 'Test' };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockThread), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const thread = client.getMemoryThread({
          agentId: 'agent-1',
          threadId: 'thread-1',
        });
        await thread.get();

        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:4111/api/memory/threads/thread-1?agentId=agent-1',
          expect.any(Object),
        );
      });

      it('should get thread without agentId (storage fallback)', async () => {
        const mockThread = { id: 'thread-1', title: 'Test' };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockThread), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const thread = client.getMemoryThread({
          threadId: 'thread-1',
        });
        await thread.get();

        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:4111/api/memory/threads/thread-1',
          expect.any(Object),
        );
      });
    });

    describe('listThreadMessages', () => {
      it('should list messages with agentId', async () => {
        const mockMessages = {
          messages: [{ id: 'msg-1', content: 'Hello' }],
        };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockMessages), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const result = await client.listThreadMessages('thread-1', {
          agentId: 'agent-1',
        });

        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:4111/api/memory/threads/thread-1/messages?agentId=agent-1',
          expect.any(Object),
        );
        expect(result).toEqual(mockMessages);
      });

      it('should include system reminders when requested', async () => {
        const mockMessages = {
          messages: [{ id: 'msg-1', content: 'Hello' }],
        };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockMessages), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const result = await client.listThreadMessages('thread-1', {
          agentId: 'agent-1',
          includeSystemReminders: true,
        });

        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:4111/api/memory/threads/thread-1/messages?agentId=agent-1&includeSystemReminders=true',
          expect.any(Object),
        );
        expect(result).toEqual(mockMessages);
      });

      it('should list messages without agentId (storage fallback)', async () => {
        const mockMessages = {
          messages: [{ id: 'msg-1', content: 'Hello' }],
        };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockMessages), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const result = await client.listThreadMessages('thread-1');

        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:4111/api/memory/threads/thread-1/messages',
          expect.any(Object),
        );
        expect(result).toEqual(mockMessages);
      });

      it('should pass pagination parameters page, perPage, and orderBy correctly', async () => {
        const mockResponse = {
          messages: [{ id: 'msg-1', content: 'Hello' }],
          total: 100,
          page: 1,
          perPage: 40,
          hasMore: true,
        };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockResponse), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const result = await client.listThreadMessages('thread-1', {
          agentId: 'agent-1',
          page: 1,
          perPage: 40,
          orderBy: { field: 'createdAt', direction: 'ASC' },
        });

        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:4111/api/memory/threads/thread-1/messages?agentId=agent-1&page=1&perPage=40&orderBy=%7B%22field%22%3A%22createdAt%22%2C%22direction%22%3A%22ASC%22%7D',
          expect.any(Object),
        );
        expect(result).toEqual(mockResponse);
      });
    });

    describe('deleteThread', () => {
      it('should delete a thread with agentId', async () => {
        const mockResponse = { success: true, message: 'Thread deleted' };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockResponse), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const result = await client.deleteThread('thread-1', { agentId: 'agent-1' });

        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:4111/api/memory/threads/thread-1?agentId=agent-1',
          expect.objectContaining({ method: 'DELETE' }),
        );
        expect(result).toEqual(mockResponse);
      });

      it('should delete a network thread with networkId', async () => {
        const mockResponse = { success: true, message: 'Thread deleted' };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockResponse), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const result = await client.deleteThread('thread-1', { networkId: 'network-1' });

        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:4111/api/memory/network/threads/thread-1?networkId=network-1',
          expect.objectContaining({ method: 'DELETE' }),
        );
        expect(result).toEqual(mockResponse);
      });

      it('should throw when neither agentId nor networkId is provided', () => {
        expect(() => client.deleteThread('thread-1', {} as any)).toThrow(
          /requires exactly one of agentId or networkId/,
        );
        expect(global.fetch).not.toHaveBeenCalled();
      });

      it('should throw when opts is missing entirely', () => {
        expect(() => client.deleteThread('thread-1', undefined as any)).toThrow(
          /requires exactly one of agentId or networkId/,
        );
        expect(global.fetch).not.toHaveBeenCalled();
      });

      it('should throw when both agentId and networkId are provided', () => {
        expect(() => client.deleteThread('thread-1', { agentId: 'agent-1', networkId: 'network-1' } as any)).toThrow(
          /requires exactly one of agentId or networkId/,
        );
        expect(global.fetch).not.toHaveBeenCalled();
      });
    });
  });

  describe('Background Tasks', () => {
    let client: MastraClient;

    beforeEach(() => {
      vi.resetAllMocks();
      client = new MastraClient({ baseUrl: 'http://localhost:4111', retries: 0 });
    });

    describe('listBackgroundTasks', () => {
      it('calls GET /background-tasks with no params', async () => {
        const mockResponse = { tasks: [], total: 0 };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockResponse), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const result = await client.listBackgroundTasks();

        expect(global.fetch).toHaveBeenCalledWith('http://localhost:4111/api/background-tasks', expect.any(Object));
        expect(result).toEqual(mockResponse);
      });

      it('passes filter params as query string', async () => {
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify({ tasks: [], total: 0 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );

        await client.listBackgroundTasks({
          agentId: 'a1',
          status: 'completed',
          page: 1,
          perPage: 10,
          orderBy: 'completedAt',
          orderDirection: 'desc',
        });

        const calledUrl = (global.fetch as any).mock.calls[0][0] as string;
        expect(calledUrl).toContain('agentId=a1');
        expect(calledUrl).toContain('status=completed');
        expect(calledUrl).toContain('page=1');
        expect(calledUrl).toContain('perPage=10');
        expect(calledUrl).toContain('orderBy=completedAt');
        expect(calledUrl).toContain('orderDirection=desc');
      });

      it('serializes date params as ISO strings', async () => {
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify({ tasks: [], total: 0 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );

        const from = new Date('2024-01-01');
        const to = new Date('2024-02-01');
        await client.listBackgroundTasks({ fromDate: from, toDate: to, dateFilterBy: 'completedAt' });

        const calledUrl = (global.fetch as any).mock.calls[0][0] as string;
        expect(calledUrl).toContain(`fromDate=${encodeURIComponent(from.toISOString())}`);
        expect(calledUrl).toContain(`toDate=${encodeURIComponent(to.toISOString())}`);
        expect(calledUrl).toContain('dateFilterBy=completedAt');
      });
    });

    describe('resumeBackgroundTask', () => {
      const respondWith = (body: unknown) =>
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );
      const sent = () => {
        const [url, init] = (global.fetch as any).mock.calls[0];
        return { url, method: init.method, body: JSON.parse(init.body) };
      };

      it('POSTs the answer and the suspension it answers to the resume route', async () => {
        respondWith({ id: 'task/1', status: 'running' });
        const suspendedAt = new Date('2026-10-30T10:00:00.000Z');

        const result = await client.resumeBackgroundTask('task/1', { approved: true }, { suspendedAt });

        expect(sent()).toEqual({
          url: 'http://localhost:4111/api/background-tasks/task%2F1/resume',
          method: 'POST',
          body: { resumeData: { approved: true }, suspendedAt: '2026-10-30T10:00:00.000Z' },
        });
        expect(result).toEqual({ id: 'task/1', status: 'running' });
      });

      it('passes a suspendedAt string or epoch through unchanged and omits it when not given', async () => {
        respondWith({});
        await client.resumeBackgroundTask('t1', 'yes', { suspendedAt: 1793370000000 });
        expect(sent().body).toEqual({ resumeData: 'yes', suspendedAt: 1793370000000 });

        (global.fetch as any).mockClear();
        respondWith({});
        await client.resumeBackgroundTask('t1', null);
        expect(sent().body).toEqual({ resumeData: null });
      });

      it('sends the answer once: a lost response is not retried, so the answer cannot land twice', async () => {
        const retrying = new MastraClient({ baseUrl: 'http://localhost:4111', retries: 2, backoffMs: 1 });
        (global.fetch as any).mockRejectedValueOnce(new TypeError('fetch failed'));
        respondWith({ id: 't1', status: 'running' });

        await expect(retrying.resumeBackgroundTask('t1', { approved: true })).rejects.toThrow('fetch failed');
        expect(global.fetch).toHaveBeenCalledTimes(1);
      });
    });

    describe('getBackgroundTask', () => {
      it('calls GET /background-tasks/:backgroundTaskId', async () => {
        const mockTask = { id: 'background-task-1', status: 'completed', toolName: 'tool' };
        (global.fetch as any).mockResolvedValueOnce(
          new Response(JSON.stringify(mockTask), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );

        const result = await client.getBackgroundTask('background-task-1');

        expect(global.fetch).toHaveBeenCalledWith(
          'http://localhost:4111/api/background-tasks/background-task-1',
          expect.any(Object),
        );
        expect(result).toEqual(mockTask);
      });
    });

    it('streams parsed background-task SSE events', async () => {
      const encoder = new TextEncoder();
      (global.fetch as any).mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(': keepalive\r\ndata: {"status":"comple'));
              controller.enqueue(encoder.encode('ted"}\r\n\r\n'));
              controller.close();
            },
          }),
          { status: 200 },
        ),
      );

      const stream = await client.streamBackgroundTasks({ taskId: 'task-1' });
      const reader = stream.getReader();

      await expect(reader.read()).resolves.toMatchObject({ done: false, value: { status: 'completed' } });
      await expect(reader.read()).resolves.toMatchObject({ done: true });
      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/background-tasks/stream?taskId=task-1',
        expect.any(Object),
      );
    });
  });

  describe('Agent Builder Actions', () => {
    let client: MastraClient;

    beforeEach(() => {
      vi.resetAllMocks();
      client = new MastraClient({ baseUrl: 'http://localhost:4111', retries: 0 });
    });

    it('getAgentBuilderActions should hit /agent-builder (no trailing slash)', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );

      await client.getAgentBuilderActions();

      expect(global.fetch).toHaveBeenCalledWith('http://localhost:4111/api/agent-builder', expect.any(Object));
    });
  });

  describe('Stored Skills', () => {
    let client: MastraClient;

    beforeEach(() => {
      vi.resetAllMocks();
      client = new MastraClient({ baseUrl: 'http://localhost:4111', retries: 0 });
    });

    it('createStoredSkill should POST the required description and other fields', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );

      await client.createStoredSkill({
        name: 'my-skill',
        description: 'Does a thing',
        instructions: 'Run the thing',
      });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/stored/skills');
      expect(init.method).toBe('POST');
      const body = JSON.parse(init.body);
      expect(body).toMatchObject({
        name: 'my-skill',
        description: 'Does a thing',
        instructions: 'Run the thing',
      });
    });
  });

  describe('Dataset Experiments', () => {
    const mockSuccess = () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(
          JSON.stringify({ experiments: [], pagination: { total: 0, page: 0, perPage: 10, hasMore: false } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    };

    beforeEach(() => {
      vi.resetAllMocks();
      client = new MastraClient({ baseUrl: 'http://localhost:4111', retries: 0 });
    });

    it('serializes grouping filters for global experiment listings including trialIndex 0', async () => {
      mockSuccess();

      await client.listExperiments({
        page: 2,
        perPage: 25,
        experimentSetId: 'set-1',
        comparisonId: 'comparison-1',
        variantId: 'variant-1',
        trialIndex: 0,
      });

      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/experiments?page=2&perPage=25&experimentSetId=set-1&comparisonId=comparison-1&variantId=variant-1&trialIndex=0',
        expect.any(Object),
      );
    });

    it('serializes grouping filters for dataset experiment listings including trialIndex 0', async () => {
      mockSuccess();

      await client.listDatasetExperiments('dataset/1', {
        experimentSetId: 'set 1',
        comparisonId: 'comparison-1',
        variantId: 'variant-1',
        trialIndex: 0,
      });

      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/datasets/dataset%2F1/experiments?experimentSetId=set+1&comparisonId=comparison-1&variantId=variant-1&trialIndex=0',
        expect.any(Object),
      );
    });

    it('serializes target filters for experiment listings', async () => {
      mockSuccess();

      await client.listExperiments({ targetType: 'agent', targetId: 'agent-1' });
      mockSuccess();
      await client.listDatasetExperiments('dataset-1', { targetType: 'workflow', targetId: 'wf 1' });

      expect(global.fetch).toHaveBeenNthCalledWith(
        1,
        'http://localhost:4111/api/experiments?targetType=agent&targetId=agent-1',
        expect.any(Object),
      );
      expect(global.fetch).toHaveBeenNthCalledWith(
        2,
        'http://localhost:4111/api/datasets/dataset-1/experiments?targetType=workflow&targetId=wf+1',
        expect.any(Object),
      );
    });

    it('serializes target filters as repeated targetIds for dataset listings', async () => {
      mockSuccess();

      await client.listDatasets({ page: 0, perPage: 20, targetType: 'agent', targetIds: ['a1', 'a 2'] });

      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/datasets?page=0&perPage=20&targetType=agent&targetIds=a1&targetIds=a+2',
        expect.any(Object),
      );
    });

    it('serializes datasetIds as repeated query params for dataset listings', async () => {
      mockSuccess();

      await client.listDatasets({ datasetIds: ['ds-1', 'ds 2'] });

      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/datasets?datasetIds=ds-1&datasetIds=ds+2',
        expect.any(Object),
      );
    });

    it('returns no datasets without a request when datasetIds is empty', async () => {
      const result = await client.listDatasets({ datasetIds: [] });

      expect(global.fetch).not.toHaveBeenCalled();
      expect(result).toEqual({
        datasets: [],
        pagination: { total: 0, page: 0, perPage: false, hasMore: false },
      });
    });

    it('serializes orderBy as bracket-notation params for dataset and experiment listings', async () => {
      mockSuccess();
      await client.listDatasets({ orderBy: { field: 'name', direction: 'ASC' } });
      mockSuccess();
      await client.listDatasetItems('dataset-1', { orderBy: { field: 'updatedAt', direction: 'DESC' } });
      mockSuccess();
      await client.listExperiments({ orderBy: { field: 'status', direction: 'ASC' } });
      mockSuccess();
      await client.listDatasetExperiments('dataset-1', { orderBy: { field: 'createdAt', direction: 'ASC' } });
      mockSuccess();
      await client.listDatasetExperimentResults('dataset-1', 'experiment-1', {
        orderBy: { field: 'startedAt', direction: 'DESC' },
      });

      const urls = (global.fetch as any).mock.calls.map((call: [string]) => decodeURIComponent(call[0]));
      expect(urls).toEqual([
        'http://localhost:4111/api/datasets?orderBy[field]=name&orderBy[direction]=ASC',
        'http://localhost:4111/api/datasets/dataset-1/items?orderBy[field]=updatedAt&orderBy[direction]=DESC',
        'http://localhost:4111/api/experiments?orderBy[field]=status&orderBy[direction]=ASC',
        'http://localhost:4111/api/datasets/dataset-1/experiments?orderBy[field]=createdAt&orderBy[direction]=ASC',
        'http://localhost:4111/api/datasets/dataset-1/experiments/experiment-1/results?orderBy[field]=startedAt&orderBy[direction]=DESC',
      ]);
    });

    it('serializes tags as repeated query params for experiment result listings', async () => {
      mockSuccess();

      await client.listDatasetExperimentResults('dataset-1', 'experiment-1', { page: 1, tags: ['a', 'b c'] });

      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/datasets/dataset-1/experiments/experiment-1/results?page=1&tags=a&tags=b+c',
        expect.any(Object),
      );
    });

    it('sends the review status filter for experiment result listings', async () => {
      mockSuccess();

      await client.listDatasetExperimentResults('dataset-1', 'experiment-1', { perPage: 100, status: 'needs-review' });

      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/datasets/dataset-1/experiments/experiment-1/results?perPage=100&status=needs-review',
        expect.any(Object),
      );
    });

    it('issues a DELETE for a dataset-scoped experiment', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await client.deleteDatasetExperiment('dataset/1', 'experiment/1');

      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/datasets/dataset%2F1/experiments/experiment%2F1',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });

    it('scopes a dataset experiment DELETE with tenancy query parameters', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await client.deleteDatasetExperiment('dataset-1', 'experiment-1', {
        organizationId: 'org_a',
        projectId: 'proj_1',
      });

      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/datasets/dataset-1/experiments/experiment-1?organizationId=org_a&projectId=proj_1',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });

    it('issues a top-level DELETE for an experiment with tenancy query', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await client.deleteExperiment('experiment-1', { organizationId: 'org_a', projectId: 'proj_1' });

      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/experiments/experiment-1?organizationId=org_a&projectId=proj_1',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });

    it('issues a top-level GET for an experiment by id', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'experiment-1', datasetId: 'dataset-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const result = await client.getExperiment('experiment-1');

      expect(result).toMatchObject({ id: 'experiment-1', datasetId: 'dataset-1' });
      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/experiments/experiment-1',
        expect.not.objectContaining({ method: expect.anything() }),
      );
    });

    it('scopes a top-level experiment GET with tenancy query parameters', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'experiment-1', datasetId: 'dataset-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await client.getExperiment('experiment-1', { organizationId: 'org_a', projectId: 'proj_1' });

      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:4111/api/experiments/experiment-1?organizationId=org_a&projectId=proj_1',
        expect.anything(),
      );
    });

    it('posts provenance and grouping when triggering an experiment', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ experimentId: 'experiment-1', status: 'pending' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const provenance = {
        source: 'github',
        sourceId: 'mastra-ai/mastra',
        sourceVersion: 'abc123',
        metadata: { pullRequest: 20645 },
      };
      const grouping = {
        experimentSetId: 'set-1',
        comparisonId: 'comparison-1',
        variantId: 'variant-1',
        trialIndex: 0,
      };

      await client.triggerDatasetExperiment({
        datasetId: 'dataset-1',
        targetType: 'agent',
        targetId: 'agent-1',
        provenance,
        grouping,
      });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/datasets/dataset-1/experiments');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toMatchObject({
        targetType: 'agent',
        targetId: 'agent-1',
        provenance,
        grouping,
      });
    });
  });

  describe('Caller-driven Experiments', () => {
    let client: MastraClient;

    beforeEach(() => {
      vi.resetAllMocks();
      client = new MastraClient({ baseUrl: 'http://localhost:4111', retries: 0 });
    });

    it('createDatasetExperiment posts to /experiments with start: false and the caller-supplied id', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(
          JSON.stringify({ experimentId: 'wf-run-42', status: 'running', totalItems: 3, datasetVersion: 1 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const result = await client.createDatasetExperiment({
        datasetId: 'ds-1',
        id: 'wf-run-42',
        name: 'caller-driven-eval',
        targetType: 'agent',
        targetId: 'my-agent',
        scorerIds: ['accuracy'],
      });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/datasets/ds-1/experiments');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toMatchObject({
        id: 'wf-run-42',
        name: 'caller-driven-eval',
        start: false,
        targetType: 'agent',
        targetId: 'my-agent',
        scorerIds: ['accuracy'],
      });
      expect(result.experimentId).toBe('wf-run-42');
      expect(result.totalItems).toBe(3);
    });

    it('runExperimentItem posts to the run route with the attempt', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            result: { id: 'res-1', experimentId: 'exp-1', itemId: 'item-1', attempt: 0, output: { text: 'hi' } },
            scores: [{ scorerId: 'accuracy', scorerName: 'accuracy', score: 0.9, reason: null, error: null }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const { result, scores } = await client.runExperimentItem({
        datasetId: 'ds-1',
        experimentId: 'exp-1',
        itemId: 'item-1',
        attempt: 0,
      });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/datasets/ds-1/experiments/exp-1/items/item-1/run');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toMatchObject({ attempt: 0 });
      expect(result.id).toBe('res-1');
      expect(scores[0]?.score).toBe(0.9);
    });

    it('submitExperimentResult posts itemId, attempt, output, and scores to the results route', async () => {
      const scores = [{ scorerId: 'accuracy', score: 0.92, reason: 'ok' }];
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'res-1', experimentId: 'exp-1', itemId: 'item-1', attempt: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const result = await client.submitExperimentResult({
        datasetId: 'ds-1',
        experimentId: 'exp-1',
        itemId: 'item-1',
        attempt: 1,
        output: { answer: 42 },
        scores,
      });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/datasets/ds-1/experiments/exp-1/results');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toMatchObject({ itemId: 'item-1', attempt: 1, output: { answer: 42 }, scores });
      expect(result.attempt).toBe(1);
    });

    it('submitExperimentResult returns the scores the server could not save', async () => {
      const scoreFailures = [{ scorerId: 'tone', error: 'Scores storage domain is not available' }];
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'res-1', itemId: 'item-1', attempt: 0, scoreFailures }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const result = await client.submitExperimentResult({
        datasetId: 'ds-1',
        experimentId: 'exp-1',
        itemId: 'item-1',
        scores: [{ scorerId: 'tone', score: 0.5 }],
      });

      expect(result.scoreFailures).toEqual(scoreFailures);
    });

    it('submitExperimentResult leaves scoreFailures unknown when an older server omits it', async () => {
      // Servers that predate scoreFailures send only the row; a missing field doesn't mean every score was saved.
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'res-1', itemId: 'item-1', attempt: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const result = await client.submitExperimentResult({
        datasetId: 'ds-1',
        experimentId: 'exp-1',
        itemId: 'item-1',
        scores: [{ scorerId: 'tone', score: 0.5 }],
      });

      expect(result.scoreFailures).toBeUndefined();
    });

    it('finalizeExperiment posts to the finalize route and returns the updated experiment', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: 'exp-1', status: 'completed', succeededCount: 2, failedCount: 1, skippedCount: 0 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const result = await client.finalizeExperiment({ datasetId: 'ds-1', experimentId: 'exp-1' });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/datasets/ds-1/experiments/exp-1/finalize');
      expect(init.method).toBe('POST');
      expect(result.status).toBe('completed');
      expect(result.succeededCount).toBe(2);
    });
  });

  describe('Dataset Item Tool Mocks', () => {
    let client: MastraClient;

    beforeEach(() => {
      vi.resetAllMocks();
      client = new MastraClient({ baseUrl: 'http://localhost:4111', retries: 0 });
    });

    it('addDatasetItem posts toolMocks in the request body', async () => {
      const toolMocks = [{ toolName: 'getWeather', args: { city: 'Seattle' }, output: { temp: 52 } }];
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'item-1', toolMocks }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const result = await client.addDatasetItem({ datasetId: 'ds-1', input: { q: 'x' }, toolMocks });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/datasets/ds-1/items');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toMatchObject({ input: { q: 'x' }, toolMocks });
      expect(result.toolMocks).toEqual(toolMocks);
    });

    it('addDatasetItem posts externalId in the request body', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'item-1', externalId: 'source-item-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const result = await client.addDatasetItem({
        datasetId: 'ds-1',
        externalId: 'source-item-1',
        input: { q: 'x' },
      });

      const [, init] = (global.fetch as any).mock.calls[0];
      expect(JSON.parse(init.body)).toMatchObject({ externalId: 'source-item-1', input: { q: 'x' } });
      expect(result.externalId).toBe('source-item-1');
    });

    it('batchInsertDatasetItems posts externalId in each item', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ items: [{ id: 'item-1', externalId: 'source-item-1' }], count: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await client.batchInsertDatasetItems({
        datasetId: 'ds-1',
        items: [{ externalId: 'source-item-1', input: { q: 'x' } }],
      });

      const [, init] = (global.fetch as any).mock.calls[0];
      expect(JSON.parse(init.body)).toMatchObject({
        items: [{ externalId: 'source-item-1', input: { q: 'x' } }],
      });
    });

    it('updateDatasetItem posts toolMocks in the request body', async () => {
      const toolMocks = [{ toolName: 'write', args: { f: 'a' }, output: 'ok' }];
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'item-1', toolMocks }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await client.updateDatasetItem({ datasetId: 'ds-1', itemId: 'item-1', toolMocks });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/datasets/ds-1/items/item-1');
      expect(init.method).toBe('PATCH');
      expect(JSON.parse(init.body)).toMatchObject({ toolMocks });
    });

    it('purgeDatasetItem deletes the tenant-scoped purge endpoint', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await expect(
        client.purgeDatasetItem('ds/1', 'item/1', { organizationId: 'org/1', projectId: 'project/1' }),
      ).resolves.toEqual({ success: true });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe(
        'http://localhost:4111/api/datasets/ds%2F1/items/item%2F1/purge?organizationId=org%2F1&projectId=project%2F1',
      );
      expect(init.method).toBe('DELETE');
    });

    it('addDatasetItem posts scorerIds and returns them', async () => {
      const scorerIds = ['quality', 'safety'];
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'item-1', scorerIds }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const result = await client.addDatasetItem({ datasetId: 'ds-1', input: { q: 'x' }, scorerIds });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/datasets/ds-1/items');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toMatchObject({ input: { q: 'x' }, scorerIds });
      expect(result.scorerIds).toEqual(scorerIds);
    });

    it('triggerDatasetExperiment posts name, description, and metadata in the request body', async () => {
      const name = 'smoke-run';
      const description = 'baseline quality check';
      const metadata = { model: 'anthropic/claude-haiku-4-5' };
      (global.fetch as any).mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            experimentId: 'exp-1',
            status: 'pending',
            totalItems: 1,
            succeededCount: 0,
            failedCount: 0,
            startedAt: new Date().toISOString(),
            completedAt: null,
            results: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      await client.triggerDatasetExperiment({
        datasetId: 'ds-1',
        targetType: 'agent',
        targetId: 'agent-1',
        name,
        description,
        metadata,
      });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/datasets/ds-1/experiments');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toMatchObject({
        targetType: 'agent',
        targetId: 'agent-1',
        name,
        description,
        metadata,
      });
    });

    it('triggerDatasetExperiment posts agentModel in the request body', async () => {
      const agentModel = { provider: 'openai', modelId: 'gpt-5-mini' };
      (global.fetch as any).mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            experimentId: 'exp-1',
            status: 'pending',
            totalItems: 1,
            succeededCount: 0,
            failedCount: 0,
            startedAt: new Date().toISOString(),
            completedAt: null,
            results: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      await client.triggerDatasetExperiment({
        datasetId: 'ds-1',
        targetType: 'agent',
        targetId: 'agent-1',
        agentModel,
      });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/datasets/ds-1/experiments');
      expect(JSON.parse(init.body)).toMatchObject({ targetType: 'agent', targetId: 'agent-1', agentModel });
    });

    it('updateDatasetExperiment should PATCH the experiment route with name, description and metadata', async () => {
      const updated = { id: 'exp-1', datasetId: 'ds-1', name: 'renamed', description: 'new desc', metadata: { k: 1 } };
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify(updated), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );

      const result = await client.updateDatasetExperiment({
        datasetId: 'ds-1',
        experimentId: 'exp-1',
        name: 'renamed',
        description: 'new desc',
        metadata: { k: 1 },
      });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/datasets/ds-1/experiments/exp-1');
      expect(init.method).toBe('PATCH');
      expect(JSON.parse(init.body)).toEqual({ name: 'renamed', description: 'new desc', metadata: { k: 1 } });
      expect(result).toEqual(updated);
    });

    it('batchInsertDatasetItems preserves an explicit empty scorerIds override', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ items: [{ id: 'item-1', scorerIds: [] }], count: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const result = await client.batchInsertDatasetItems({
        datasetId: 'ds-1',
        items: [{ input: { q: 'x' }, scorerIds: [] }],
      });

      const [, init] = (global.fetch as any).mock.calls[0];
      expect(JSON.parse(init.body)).toMatchObject({ items: [{ input: { q: 'x' }, scorerIds: [] }] });
      expect(result.items[0]?.scorerIds).toEqual([]);
    });

    it('updateDatasetItem posts null to clear a scorerIds override', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'item-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await client.updateDatasetItem({ datasetId: 'ds-1', itemId: 'item-1', scorerIds: null });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/datasets/ds-1/items/item-1');
      expect(init.method).toBe('PATCH');
      expect(JSON.parse(init.body)).toEqual({ scorerIds: null });
    });
  });

  describe('Dataset Item Version Preconditions', () => {
    let client: MastraClient;

    beforeEach(() => {
      vi.resetAllMocks();
      client = new MastraClient({ baseUrl: 'http://localhost:4111', retries: 0 });
    });

    it('updateDatasetItem posts expectedItemVersion in the request body', async () => {
      (global.fetch as any).mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'item-1', datasetVersion: 5 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      await client.updateDatasetItem({
        datasetId: 'ds-1',
        itemId: 'item-1',
        input: { q: 'y' },
        expectedItemVersion: 4,
      });

      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(url).toBe('http://localhost:4111/api/datasets/ds-1/items/item-1');
      expect(init.method).toBe('PATCH');
      expect(JSON.parse(init.body)).toEqual({ input: { q: 'y' }, expectedItemVersion: 4 });
    });
  });
});
