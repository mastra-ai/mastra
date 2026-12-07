import { useEffect, useState } from 'react';
import { formatTimeAgo } from './environment-build';
import { Txt } from '@/ds/components/Txt';

const REFRESH_MS = 30_000;

/** When a build ran, as `20 minutes ago`. */
export function EnvironmentBuildTime({ iso }: { iso: string }) {
  const at = Date.parse(iso);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), REFRESH_MS);
    return () => clearInterval(timer);
  }, []);
  if (Number.isNaN(at)) return null;
  return (
    <Txt as="span" variant="meta" tone="muted">
      {formatTimeAgo(at, now)}
    </Txt>
  );
}
