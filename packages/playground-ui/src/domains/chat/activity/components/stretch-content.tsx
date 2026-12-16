import type { ActivitySegment } from '../model/activity-segments';
import type { ToolSource } from '../model/activity-words';
import { CallsPanel } from './calls-panel';
import { StretchSegment } from './stretch-segment';
import { StretchThought } from './stretch-thought';
import { ActivityContent } from '@/ds/components/ai/activity';

/**
 * What an open stretch shows. Thoughts read like the answer, flush and full width; calls alone are one capped
 * list; a single call opens straight to its body.
 */
export function StretchContent({
  segments,
  live,
  source,
}: {
  segments: readonly ActivitySegment[];
  live: boolean;
  source?: ToolSource;
}) {
  if (segments.length > 1) {
    return (
      <ActivityContent flush>
        {segments.map((segment, index) => (
          <StretchSegment
            key={segment.key}
            segment={segment}
            live={live && index === segments.length - 1}
            source={source}
          />
        ))}
      </ActivityContent>
    );
  }

  const [only] = segments;
  if (!only) return null;
  if (only.kind === 'calls') return <CallsPanel calls={only.calls} live={live} />;
  if (only.kind === 'call') return <ActivityContent className="max-w-[40rem]">{only.body}</ActivityContent>;
  if (only.kind === 'signal') return <ActivityContent flush>{only.row}</ActivityContent>;
  return (
    <ActivityContent flush>
      <StretchThought content={only.content} />
    </ActivityContent>
  );
}
