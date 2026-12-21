import { CollapsibleTrigger } from '@mastra/playground-ui/components/Collapsible';
import { DisclosureChevron } from '@mastra/playground-ui/components/DisclosureChevron';

/** Chevron, then a muted label, flush with the field labels. */
export function AdvancedToggle() {
  return (
    <CollapsibleTrigger variant="label" tone="muted" className="h-control-md w-fit">
      {/* The chevron's ink starts ~5px inside its box: pull it onto the labels' edge. Turned, it sits 2px further in. */}
      <DisclosureChevron direction="right" className="-mr-0.5 -ml-1 size-icon-md in-aria-expanded:translate-x-[2px]" />
      Advanced
    </CollapsibleTrigger>
  );
}
