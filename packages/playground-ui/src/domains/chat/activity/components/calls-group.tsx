import type { ActivityCall } from '../model/activity-members';
import type { ToolSource } from '../model/activity-words';
import { useDisclosureStore, useIsOpen } from '../use-activity-disclosure';
import { ActivityFold } from './activity-fold';
import { CallsPanel } from './calls-panel';

/** Calls made between two thoughts, folded into one line that reads live only while one of them runs. */
export function CallsGroup({
  calls,
  live,
  source,
}: {
  calls: readonly ActivityCall[];
  live: boolean;
  source?: ToolSource;
}) {
  const store = useDisclosureStore();
  const keys = calls.map(call => call.key);
  const open = useIsOpen(store, 'group', keys);
  const running = live && calls.some(call => call.status === 'running');

  function toggle(next: boolean) {
    store.setOpen('group', keys, next);
  }

  return (
    <ActivityFold calls={calls} live={running} open={open} onOpenChange={toggle} foldable source={source}>
      <CallsPanel calls={calls} live={running} />
    </ActivityFold>
  );
}
