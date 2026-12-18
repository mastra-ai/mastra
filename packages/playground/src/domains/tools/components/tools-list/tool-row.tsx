import { DataList } from '@mastra/playground-ui/components/DataList';
import type { useDataListKeyboard } from '@mastra/playground-ui/components/DataList';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { truncateString } from '@mastra/playground-ui/utils/truncate-string';
import type { ToolWithAgents } from '@/domains/tools/utils/prepareToolsTable';

export interface ToolRowProps {
  tool: ToolWithAgents;
  /** The tool open in the drawer. */
  featured: boolean;
  rowProps: ReturnType<ReturnType<typeof useDataListKeyboard>['getRowProps']>;
}

export function ToolRow({ tool, featured, rowProps }: ToolRowProps) {
  const { paths, Link } = useLinkComponent();

  const name = truncateString(tool.id, 50);
  const description = truncateString(tool.description ?? '', 200);
  const agentsCount = tool.agents.length;

  return (
    <DataList.RowLink to={paths.toolLink(tool.id)} LinkComponent={Link} featured={featured} {...rowProps}>
      <DataList.NameCell>{name}</DataList.NameCell>
      <DataList.DescriptionCell>{description}</DataList.DescriptionCell>
      <DataList.TextCell align="center">{agentsCount || ''}</DataList.TextCell>
    </DataList.RowLink>
  );
}
