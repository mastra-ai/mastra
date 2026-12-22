import { useRef, useState } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';

export function DetailsCardFactText({ value }: { value: string }) {
  const [open, setOpen] = useState(false);
  const text = useRef<HTMLElement>(null);
  const tap = useRef<{ wasOpen: boolean }>(undefined);

  const changeOpen = (nextOpen: boolean) => {
    const element = text.current;
    setOpen(nextOpen && Boolean(element && element.scrollWidth > element.clientWidth));
  };

  return (
    <Tooltip open={open} onOpenChange={changeOpen}>
      <TooltipTrigger
        focusable
        render={<Txt ref={text} as="span" variant="body-sm" tone="muted" truncate className="min-w-0" />}
        onPointerDown={event => {
          tap.current = event.pointerType === 'touch' ? { wasOpen: open } : undefined;
          if (tap.current) event.preventBaseUIHandler();
        }}
        onClick={event => {
          const touch = tap.current;
          tap.current = undefined;
          if (!touch) return;
          event.preventBaseUIHandler();
          changeOpen(!touch.wasOpen);
        }}
      >
        {value}
      </TooltipTrigger>
      <TooltipContent className="max-w-64">
        <Txt as="span" variant="caption" wrap="anywhere">
          {value}
        </Txt>
      </TooltipContent>
    </Tooltip>
  );
}
