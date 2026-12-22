import { Mastra } from '@mastra/core/mastra';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@mastra/core/coding-agent', () => ({
  createCodingAgent: vi.fn(() => ({ id: 'code-agent' })),
}));

vi.mock('@mastra/core/agent-controller', () => ({
  AgentController: class {
    readonly id = 'mastra-code';
    async init() {}
    __registerMastra() {}
    getChannels() {
      return undefined;
    }
  },
}));

describe('mountRestrictedAgentControllerOnMastra with a real Mastra', () => {
  it('registers the controller so the supplied Mastra can find it', async () => {
    const { mountRestrictedAgentControllerOnMastra } = await import('./restricted.js');
    const mastra = new Mastra({ logger: false });

    const result = await mountRestrictedAgentControllerOnMastra({
      mastra,
      controllerId: 'restricted-code',
      project: { resourceId: 'remote-project-1', name: 'remote-project', rootPath: '/remote/workspace' },
      model: { specificationVersion: 'v2' },
      instructions: 'Use only host-provided capabilities.',
      modes: [{ id: 'build', metadata: { default: true } }],
      allowedTools: ['remote_read'],
      tools: { remote_read: { execute: async () => 'remote contents' } },
      workspace: { id: 'remote-workspace' },
      storage: { id: 'remote-storage' },
      memory: false,
    } as any);

    expect(result.mastra).toBe(mastra);
    expect(mastra.getAgentController('restricted-code')).toBe(result.controller);
    expect(mastra.getAgentControllerById('mastra-code')).toBe(result.controller);
    expect(Object.keys(mastra.listAgentControllers())).toEqual(['restricted-code']);
  });
});
