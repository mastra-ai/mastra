import { describeWorkspaceError } from './workspace-error-message';
import { Txt } from '@/ds/components/Txt/Txt';
import { IconExclamationCircle } from '@/ds/icons/central/IconExclamationCircle';

/** The row standing for a folder whose listing failed. */
export function ErrorRow({ error }: { error: Error }) {
  return (
    <>
      <IconExclamationCircle tone="destructive" className="size-icon-xs shrink-0" />
      <Txt as="span" variant="caption" tone="muted" truncate>
        {describeWorkspaceError(error, 'Could not load folder.')}
      </Txt>
    </>
  );
}
