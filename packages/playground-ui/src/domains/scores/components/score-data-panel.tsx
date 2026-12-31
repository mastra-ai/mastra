import { ScoreDataPanelView } from './score-data-panel-view';
import type { ScoreDataPanelViewProps } from './score-data-panel-view';
import { useLinkComponent } from '@/lib/framework';

export type ScoreDataPanelProps = Omit<ScoreDataPanelViewProps, 'onOpenTrace'>;

/**
 * Studio's score drawer: {@link ScoreDataPanelView} opening the trace and span through the app's router. The host
 * passes its dataset dialog (`renderDatasetDialog`), which loads the datasets and saves the item.
 */
export function ScoreDataPanel(props: ScoreDataPanelProps) {
  const { navigate, paths } = useLinkComponent();
  // An app with no trace page (its builder returns '') shows the ids as text.
  const onOpenTrace = paths.traceLink('_')
    ? (traceId: string, spanId?: string) => navigate(paths.traceLink(traceId, spanId))
    : undefined;
  return <ScoreDataPanelView {...props} onOpenTrace={onOpenTrace} />;
}
