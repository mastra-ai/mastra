import { EmptyState } from '@/ds/components/EmptyState';

/** The right column before the user picks a version to compare with. */
export function DatasetItemVersionNotPicked() {
  return (
    <EmptyState
      className="h-full"
      titleSlot="No version selected"
      descriptionSlot="Pick a version above to compare it with the one on the left."
    />
  );
}
