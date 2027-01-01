import { describe, expect, it } from 'vitest';

import { treePathOf } from './tree-path';

describe('treePathOf', () => {
  it("places a relative path from the agent's directory, which can be one checkout of several", () => {
    const at = { rootPath: '/workspace', workingDirectory: '/workspace/mastra' };

    expect(treePathOf('packages/a.ts', at)).toBe('mastra/packages/a.ts');
    expect(treePathOf('../docs/b.md', at)).toBe('docs/b.md');
    expect(treePathOf('/workspace/docs/./b.md', at)).toBe('docs/b.md');
  });

  it('finds no place for a file outside the workspace, nor for one in a folder named alike', () => {
    expect(treePathOf('/tmp/plan.md', { rootPath: '/workspace' })).toBeUndefined();
    expect(treePathOf('/workspace-old/a.ts', { rootPath: '/workspace' })).toBeUndefined();
    expect(treePathOf('../../etc/passwd', { rootPath: '/workspace' })).toBeUndefined();
  });

  it("falls back to the agent's directory on a server that sends no root, and gives up without either", () => {
    expect(treePathOf('/workspace/src/a.ts', { rootPath: undefined, workingDirectory: '/workspace' })).toBe('src/a.ts');
    expect(treePathOf('src/a.ts', { rootPath: undefined })).toBeUndefined();
  });
});
