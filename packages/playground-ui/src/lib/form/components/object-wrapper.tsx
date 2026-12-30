import type { ObjectWrapperProps } from '@autoform/react';
import { useContext } from 'react';
import { FieldPathContext, ROOT_FIELD_KEY } from '../field-context';
import { useSectionDisclosure } from '../use-section-disclosure';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Txt } from '@/ds/components/Txt';
import { IconCodeBrackets } from '@/ds/icons/central/IconCodeBrackets';

export function ObjectWrapper({ label, children }: ObjectWrapperProps) {
  if (label === ROOT_FIELD_KEY || label === '') return <div className="flex flex-col gap-2">{children}</div>;

  return <ObjectGroup label={label}>{children}</ObjectGroup>;
}

function ObjectGroup({ label, children }: Pick<ObjectWrapperProps, 'label' | 'children'>) {
  const path = useContext(FieldPathContext);
  const { expanded, invalid, setExpanded } = useSectionDisclosure(path, false);

  return (
    <Collapsible open={expanded} onOpenChange={setExpanded}>
      <CollapsibleTrigger variant="caption" tone="muted" className="min-h-11">
        <DisclosureChevron direction="right" className="size-3.5" />
        <span className="flex min-w-0 items-center gap-1.5">
          <IconCodeBrackets aria-hidden className="size-icon-sm" />
          {label}
        </span>
        {invalid && (
          <Txt as="span" variant="meta" tone="destructive" className="ml-auto shrink-0">
            Needs input
          </Txt>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted gap="field" nested>
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}
