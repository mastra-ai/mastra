import { createHash } from 'node:crypto';

/** Explicit allowlist of operational fields. Never pass native errors, proposals or link inputs. */
export interface ApprovalEvent {
  approvalId: string;
  event: string;
  at?: number;
  category?: string;
  source?: 'email' | 'operator';
  decision?: 'approved' | 'declined' | 'cancel_requested';
  mode?: 'confirmation' | 'one-click-demo';
}

/** A logger cannot change a committed business outcome. IDs outside the lowercase UUID pattern are hashed. */
export function emitApprovalEvent(log: ((event: ApprovalEvent) => void) | undefined, value: ApprovalEvent): void {
  if (!log) return;
  try {
    const approvalId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.approvalId)
      ? value.approvalId
      : createHash('sha256').update(value.approvalId).digest('hex');
    const result = log({
      approvalId,
      event: value.event,
      ...(value.at === undefined ? {} : { at: value.at }),
      ...(value.category === undefined ? {} : { category: value.category }),
      ...(value.source === undefined ? {} : { source: value.source }),
      ...(value.decision === undefined ? {} : { decision: value.decision }),
      ...(value.mode === undefined ? {} : { mode: value.mode }),
    });
    void Promise.resolve(result).catch(() => {
      // A rejected diagnostic write cannot affect approval processing.
    });
  } catch {
    // A diagnostic sink never authorizes or rolls back work.
  }
}
