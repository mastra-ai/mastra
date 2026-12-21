/** The words for each decision and its outcome, for products that name them differently. */
export interface ToolApprovalLabels {
  pending: string;
  approve: string;
  decline: string;
  approved: string;
  declined: string;
}

export const defaultToolApprovalLabels: ToolApprovalLabels = {
  pending: 'Approval required',
  approve: 'Approve',
  decline: 'Decline',
  approved: 'Approved',
  declined: 'Declined',
};
