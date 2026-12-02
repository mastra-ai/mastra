import { Notice } from '@mastra/playground-ui/components/Notice';
import { ShieldCheck } from 'lucide-react';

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
  const save = useSaveIntakeBindingMutation();
  const waiting = (useIntakeBindingsQuery().data ?? []).filter(
    binding => binding.integrationId === integrationId && binding.approvedAt === null,
  );
  if (waiting.length === 0) return null;

  const names = waiting.map(
    binding => factories.find(factory => factory.id === binding.factoryProjectId)?.name ?? binding.factoryProjectId,
  );
  const approve = () => {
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
    </Notice>
  );
}
