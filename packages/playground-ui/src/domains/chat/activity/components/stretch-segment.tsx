import type { ActivitySegment } from '../model/activity-segments';
import type { ToolSource } from '../model/activity-words';
import { CallsGroup } from './calls-group';
import { StretchThought } from './stretch-thought';

/** A thought reads as prose; calls made between two thoughts fold into a group; a lone call is its own row. */
export function StretchSegment({
  segment,
  live,
  source,
}: {
  segment: ActivitySegment;
  live: boolean;
  source?: ToolSource;
}) {
  if (segment.kind === 'thought') {
    return (
      <div className="py-1.5">
        <StretchThought content={segment.content} />
      </div>
    );
  }
  if (segment.kind === 'signal') return <div className="py-1.5">{segment.row}</div>;
  if (segment.kind === 'calls') return <CallsGroup calls={segment.calls} live={live} source={source} />;
  return segment.row;
}
