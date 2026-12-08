import { useState } from 'react';

import { extractOmMarkers } from '../lib/extract-markers';
import { findRecordIdAtOrBefore, getObservationTimestampMs } from '../lib/replay-selection';
import { getLatestThreadContextWindowState } from '../lib/thread-context-window-state';
import { timestampsToTDomain } from '../lib/timeline';
import type { TDomain } from '../lib/timeline';
import type { MemoryMessage, OMHistoryRecord } from '../types';
import { FlameGraph } from './flame-graph';
import type { ZoomRange } from './flame-graph';
import { ObservationDetailView } from './observation-detail-view';
import { ThreadContextProgress } from './thread-context-progress';

export interface MemoryStudioPanelContentProps {
  messages: MemoryMessage[];
  omRecords: OMHistoryRecord[];
  /** Replay cursor (ms epoch) driven by the timeline; selects the matching observation. */
  selectedTimestamp?: number | null;
  /** Fired when the flame graph timeline is clicked, surfacing the replay cursor. */
  onSelectTimestamp?: (timestamp: number | null) => void;
  /**
   * Authoritative context-window token counts/thresholds supplied by the caller
   * (e.g. derived from the OM record + live stream progress). When provided these
   * take precedence over the values re-derived from message markers, keeping this
   * panel aligned with the OM sidebar. Marker-derived values remain the fallback
   * for standalone usage.
   */
  contextWindow?: {
    messageTokens?: number;
    messageThreshold?: number;
    memoryTokens?: number;
    memoryThreshold?: number;
  };
}

/** A zoom the user picked, remembered with the time range it was picked in. */
interface PickedZoom {
  range: ZoomRange;
  domain: TDomain;
}

/** The picked zoom while the thread still spans the same time range; the whole range otherwise. */
const currentZoom = (picked: PickedZoom | undefined, domain: TDomain): ZoomRange => {
  if (picked && picked.domain.tMin === domain.tMin && picked.domain.tMax === domain.tMax) return picked.range;
  return { left: domain.tMin, right: domain.tMax };
};

/** The observations recorded inside the zoom range; all of them while the whole range shows. */
const recordsInRange = (records: OMHistoryRecord[], range: ZoomRange, domain: TDomain) => {
  // The full-domain case is a strict pass-through so an untouched range never
  // hides records (e.g. observations outside the message-derived domain).
  if (range.left <= domain.tMin && range.right >= domain.tMax) return records;
  return records.filter(record => {
    const t = getObservationTimestampMs(record);
    return t >= range.left && t <= range.right;
  });
};

/** The observations, context window and flame graph of a thread's observational memory. */
export function MemoryStudioPanelContent({
  messages,
  omRecords,
  selectedTimestamp,
  onSelectTimestamp,
  contextWindow,
}: MemoryStudioPanelContentProps) {
  const [manualOMRecordId, setManualOMRecordId] = useState<string | null>(null);
  const [pickedZoom, setPickedZoom] = useState<PickedZoom>();

  const markers = extractOmMarkers(messages);
  // timestampsToTDomain already returns the unit domain for an empty list.
  const tDomain = timestampsToTDomain(messages.map(m => new Date(m.createdAt).toISOString()));
  const windowState = getLatestThreadContextWindowState({ markers, omRecords });

  const memoryTokens = contextWindow?.memoryTokens ?? windowState.memoryTokens;
  const memoryThreshold = contextWindow?.memoryThreshold ?? windowState.memoryThreshold;

  // The zoom range (epoch ms) both scopes the FlameGraph charts and filters the
  // observation list. A thread spanning another time range opens it back up.
  const zoomRange = currentZoom(pickedZoom, tDomain);

  const visibleRecords = recordsInRange(omRecords, zoomRange, tDomain);

  // Replay cursor (controlled) overrides manual history selection. Resolve it
  // against the visible records so selection stays consistent with the list.
  const replayRecordId = selectedTimestamp != null ? findRecordIdAtOrBefore(visibleRecords, selectedTimestamp) : null;
  // Ignore a manual selection that the range has filtered out, so the detail
  // view falls back to a record that is actually visible instead of an empty state.
  const manualSelectionInRange =
    manualOMRecordId != null && visibleRecords.some(r => r.id === manualOMRecordId) ? manualOMRecordId : null;
  const selectedOMRecordId = replayRecordId ?? manualSelectionInRange;

  return (
    <div className="grid min-h-0 flex-1 grid-rows-[1fr_auto] overflow-hidden">
      <div className="flex min-h-0 flex-col overflow-hidden">
        <ObservationDetailView
          records={visibleRecords}
          selectedRecordId={selectedOMRecordId}
          onSelectRecord={setManualOMRecordId}
        />
      </div>
      <div className="border-t border-border">
        <ThreadContextProgress
          messageTokens={contextWindow?.messageTokens ?? windowState.messageTokens}
          messageThreshold={contextWindow?.messageThreshold ?? windowState.messageThreshold}
          memoryTokens={memoryTokens}
          memoryThreshold={memoryThreshold}
          memoryLabel="Observations"
        />
        <FlameGraph
          omRecords={omRecords}
          markers={markers}
          messages={messages}
          tDomain={tDomain}
          onSelectTimestamp={onSelectTimestamp}
          zoomRange={zoomRange}
          onZoomRangeChange={range => setPickedZoom({ range, domain: tDomain })}
        />
      </div>
    </div>
  );
}
