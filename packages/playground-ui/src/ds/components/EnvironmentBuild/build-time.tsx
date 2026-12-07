import { useEffect, useState } from 'react';
import { formatTimeAgo, formatUtcTime } from './environment-build';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip/tooltip';
import { Txt } from '@/ds/components/Txt';

const REFRESH_MS = 30_000;

/** When a build ran, as `20 minutes ago`; hovering shows the UTC time. */
export function EnvironmentBuildTime({ iso }: { iso: string }) {
  const at = Date.parse(iso);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), REFRESH_MS);
    return () => clearInterval(timer);
  }, []);
  if (Number.isNaN(at)) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Txt as="span" variant="meta" tone="muted">
            {formatTimeAgo(at, now)}
          </Txt>
        }
      />
      <TooltipContent side="right">
        <span className="flex gap-3">
          <span className="text-muted-foreground">UTC</span>
          <span className="font-mono">{formatUtcTime(at)}</span>
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
