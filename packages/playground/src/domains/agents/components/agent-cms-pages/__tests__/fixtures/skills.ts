import type { StoredSkillResponse, WorkspaceFsWriteResponse } from '@mastra/client-js';

/** Stored-skill record returned by `POST /stored/skills`. */
export const createdRefundPolicySkill: StoredSkillResponse = {
  id: 'refund-policy',
  name: 'refund-policy',
  description: 'Decide whether an order can be refunded',
  instructions: '',
  status: 'active',
  createdAt: '2026-12-30T00:00:00.000Z',
  updatedAt: '2026-12-30T00:00:00.000Z',
};

/** Success response from `POST /workspaces/:workspaceId/fs/write`. */
export const workspaceWriteOk: WorkspaceFsWriteResponse = {
  success: true,
  path: 'skills/refund-policy/SKILL.md',
};
