import {
  MODEL_DEFAULTS_TONES,
  MODEL_DEFAULTS_UNUSED_NOTE,
  MODEL_LANE_ICONS,
  MODEL_LANE_LABELS,
  lanesUsing,
} from './model-routes';
import type { FactoryModelScope, ModelDefaults, ModelLane } from './model-routes';

import { Badge } from '@/ds/components/Badge';
import { Txt } from '@/ds/components/Txt';

export function UsedByLanes({ scope, defaults }: { scope: FactoryModelScope; defaults: ModelDefaults }) {
  const lanes = lanesUsing(scope, defaults);
  if (lanes.length === 0) {
    return (
      <Txt as="span" variant="meta" tone="muted">
        {MODEL_DEFAULTS_UNUSED_NOTE}
      </Txt>
    );
  }

  return (
    <span className="flex flex-wrap items-center gap-2">
      <Txt as="span" variant="meta" tone="muted">
        Used by
      </Txt>
      {lanes.map(lane => (
        <LaneBadge key={lane} lane={lane} defaults={defaults} />
      ))}
    </span>
  );
}

function LaneBadge({ lane, defaults }: { lane: ModelLane; defaults: ModelDefaults }) {
  const LaneIcon = MODEL_LANE_ICONS[lane];
  return (
    <Badge
      size="sm"
      emphasis="subtle"
      icon={<LaneIcon className={MODEL_DEFAULTS_TONES[defaults]} aria-hidden="true" />}
    >
      {MODEL_LANE_LABELS[lane]}
    </Badge>
  );
}
