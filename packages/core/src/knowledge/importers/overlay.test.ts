import { describe, expect, it } from 'vitest';
import { emptyImportOverlayRows, ImportOverlay, KnowledgeImportBatchUnsupportedError } from './overlay';

describe('import overlay', () => {
  it('sends a move with a new key to the op-by-op path rather than moving it under its old key', async () => {
    const overlay = new ImportOverlay(emptyImportOverlayRows());
    const move = overlay.storage.movePage({
      id: 'p',
      expectedVersion: 1,
      parentId: 'q',
      key: 'renamed',
      provenance: { author: { kind: 'system', id: 'test' } } as never,
    });
    await expect(move).rejects.toBeInstanceOf(KnowledgeImportBatchUnsupportedError);
    await expect(move).rejects.toThrow(/new key/);
    expect(overlay.writes).toEqual([]);
  });
});
