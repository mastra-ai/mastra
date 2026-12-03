import type { ReactNode } from 'react';
import { ModelNotice } from '@/domains/llm/model-notice';
import type { ModelPickerNotice } from '@/domains/llm/model-picker-types';

/**
 * Under the composer: the host's warning, then what the picked model's provider needs to run. Only the provider's
 * notice? It waits for the open composer: the one-line composer has no row for it.
 */
export function ComposerModelNotices({ warning, notice }: { warning?: ReactNode; notice?: ModelPickerNotice }) {
  if (!warning && !notice) return null;
  return (
    <div className="flex flex-col gap-1 px-3 pb-1.5" data-composer-open-only={warning ? undefined : true}>
      {warning ? (
        <ModelNotice data-testid="composer-model-stale-warning" role="alert">
          {warning}
        </ModelNotice>
      ) : null}
      {notice ? (
        <ModelNotice role="status" action={notice.action}>
          {notice.message}
        </ModelNotice>
      ) : null}
    </div>
  );
}
