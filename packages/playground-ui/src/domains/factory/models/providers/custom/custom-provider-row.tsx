import type { CustomProviderInfo } from '@mastra/client-js';
import { useState } from 'react';
import { ConnectedRow, CustomEndpointIcon } from '../../provider-rows';
import type { CustomProviderActions } from '../provider-actions';
import { Button } from '@/ds/components/Button';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import type { StatusPresentation } from '@/ds/components/StatusIndicators';
import { toast } from '@/ds/components/Toaster';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';

import { IconPencil } from '@/ds/icons/central/IconPencil';
import { IconPlay } from '@/ds/icons/central/IconPlay';
import { TrashIcon } from '@/ds/icons/TrashIcon';

const REMOVING_STATUS: StatusPresentation = {
  label: 'Removing…',
  tone: 'progress',
  description: 'Deleting the custom endpoint',
};

const TESTING_STATUS: StatusPresentation = {
  label: 'Testing…',
  tone: 'progress',
  description: 'Calling the endpoint to list its models',
};

/** "N models", counting the models configured on the endpoint. */
function modelCount(provider: CustomProviderInfo): string {
  const count = provider.models.length;
  return `${count} model${count === 1 ? '' : 's'}`;
}

/** The row's status: a refused URL first, then the last connection test, which saving new settings clears. */
function endpointStatus(provider: CustomProviderInfo): StatusPresentation {
  if (provider.urlProblem) {
    return {
      label: 'URL not allowed',
      tone: 'error',
      description: `${provider.urlProblem} Edit it to use its models.`,
    };
  }
  if (!provider.lastCheck) {
    return {
      label: 'Not verified',
      tone: 'neutral',
      description: 'No connection test since these settings were saved',
    };
  }
  if (!provider.lastCheck.ok) {
    return {
      label: 'Check failed',
      tone: 'error',
      description: provider.lastCheck.message ?? 'The last connection test failed',
    };
  }
  return { label: modelCount(provider), tone: 'success', description: 'Passed the last connection test' };
}

type RowAction = 'removing' | 'testing';

const ROW_ACTION_STATUS: Record<RowAction, StatusPresentation> = {
  removing: REMOVING_STATUS,
  testing: TESTING_STATUS,
};

/** The URL, and under it why the last connection test failed, so the reason is readable without opening anything. */
function rowDetail(provider: CustomProviderInfo) {
  const failure = !provider.urlProblem && provider.lastCheck?.ok === false ? provider.lastCheck.message : undefined;
  if (!failure) return provider.url;
  return (
    <>
      {provider.url}
      {/* Clamped so a long upstream message can't stretch the row; the status description keeps the full text. */}
      <span className="line-clamp-2">{failure}</span>
    </>
  );
}

/** A custom OpenAI-compatible endpoint in a provider list, next to the built-in providers. */
export function CustomProviderRow({
  provider,
  disabled,
  actions,
  onEdit,
}: {
  provider: CustomProviderInfo;
  disabled: boolean;
  actions: Pick<CustomProviderActions, 'check' | 'remove'>;
  onEdit: () => void;
}) {
  // The action in flight; the row takes one at a time.
  const [running, setRunning] = useState<RowAction>();

  const run = async (action: RowAction, write: () => Promise<void>, failure: string) => {
    setRunning(action);
    try {
      await write();
    } catch (error) {
      toast.error((error instanceof Error && error.message) || failure);
    } finally {
      setRunning(undefined);
    }
  };

  const remove = () =>
    void run(
      'removing',
      async () => {
        await actions.remove({ id: provider.id, scope: provider.scope });
      },
      'Failed to remove the endpoint',
    );

  /** Tests the saved endpoint as stored. The server records the result, and a toast reports it. */
  const test = () =>
    void run(
      'testing',
      async () => {
        const { check } = await actions.check({ previousId: provider.id, scope: provider.scope });
        if (check.models.ok) {
          const count = check.models.models.length;
          toast.success(`${provider.name} answered and lists ${count} model${count === 1 ? '' : 's'}.`);
        } else {
          toast.error(`${provider.name} failed the connection test. ${check.models.failure.message}`);
        }
      },
      "Couldn't test the endpoint.",
    );

  return (
    <ConnectedRow
      icon={<CustomEndpointIcon />}
      title={provider.name}
      detail={rowDetail(provider)}
      status={running ? ROW_ACTION_STATUS[running] : endpointStatus(provider)}
    >
      <DropdownMenu>
        <DropdownMenu.Trigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`${provider.name} actions`}
              disabled={disabled || running !== undefined}
            >
              <IconDotGrid1x3Horizontal />
            </Button>
          }
        />
        <DropdownMenu.Content align="end">
          <DropdownMenu.Item onClick={test} disabled={Boolean(provider.urlProblem)}>
            <IconPlay /> Test connection
          </DropdownMenu.Item>
          <DropdownMenu.Item onClick={onEdit}>
            <IconPencil /> Edit
          </DropdownMenu.Item>
          <DropdownMenu.Separator />
          <DropdownMenu.Item variant="destructive" onClick={remove}>
            <TrashIcon /> Remove
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
    </ConnectedRow>
  );
}
