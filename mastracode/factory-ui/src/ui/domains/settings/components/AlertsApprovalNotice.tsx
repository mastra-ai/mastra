import { Notice } from '@mastra/playground-ui/components/Notice';
import { ShieldCheck } from 'lucide-react';
import { useState } from 'react';

import { useFactoriesQuery } from '../../../../hooks/useFactories';
import { useIntakeBindingsQuery, useSaveIntakeBindingMutation } from '../../../../hooks/useIntakeConfig';
import { useOrgKeyAdminQuery } from '../../../../hooks/use-providers';

/**
 * Mastra Alerts bindings no organization admin has saved stay inert: no triage phase or route is
 * added to their boards and no alerts reach them. An admin approves them by saving them again.
 */
export function AlertsApprovalNotice({ integrationId }: { integrationId: string }) {
  const admin = useOrgKeyAdminQuery().data === true;
  const factories = useFactoriesQuery().data ?? [];
  // One save per binding, so the mutation's own error only reflects the last one; collect every failure.
  const [failure, setFailure] = useState<string | null>(null);
  const save = useSaveIntakeBindingMutation({ onFailed: error => setFailure(error.message) });
  const waiting = (useIntakeBindingsQuery().data ?? []).filter(
    binding => binding.integrationId === integrationId && binding.approvedAt === null,
  );
  if (waiting.length === 0) return null;

  const names = waiting.map(
    binding => factories.find(factory => factory.id === binding.factoryProjectId)?.name ?? binding.factoryProjectId,
  );
  const approve = () => {
    setFailure(null);
    for (const { integrationId, sourceId, factoryProjectId, labels } of waiting) {
      save.mutate({ integrationId, sourceId, factoryProjectId, labels: labels ?? null });
    }
  };

  return (
    <Notice
      variant="warning"
      title="Waiting for an organization admin"
      action={
        admin && (
          <Notice.Button icon={<ShieldCheck />} disabled={save.isPending} onClick={approve}>
            {save.isPending ? 'Approving…' : 'Approve'}
          </Notice.Button>
        )
      }
    >
      <Notice.Message>
        {names.join(', ')} {waiting.length === 1 ? "doesn't" : "don't"} receive alerts yet. Approving adds an alert
        triage phase that starts runs on its own, so only an organization admin can.
      </Notice.Message>
      {failure && <Notice.Message>Couldn't approve: {failure}</Notice.Message>}
    </Notice>
  );
}
