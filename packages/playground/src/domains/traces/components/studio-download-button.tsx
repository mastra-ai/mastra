import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useDownloadTraceJson } from '@mastra/playground-ui/domains/traces/hooks/use-download-trace-json';

/** "Download trace JSON", loading the full trace through the Mastra client. */
export function StudioDownloadButton() {
  const { download } = useDownloadTraceJson();
  return <TracePanel.DownloadButton onDownload={download} />;
}
