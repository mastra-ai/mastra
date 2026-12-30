import { DataList } from '@mastra/playground-ui/components/DataList';
import type { useDataListKeyboard } from '@mastra/playground-ui/components/DataList';
import { IconCheckmark2Medium } from '@mastra/playground-ui/icons/central/IconCheckmark2Medium';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { truncateString } from '@mastra/playground-ui/utils/truncate-string';
import type { ProcessorInfo, ProcessorPhase } from '@mastra/react/hooks/processors';

const phaseKeys: ProcessorPhase[] = ['input', 'inputStep', 'outputStep', 'outputStream', 'outputResult'];

export interface ProcessorRowProps {
  processor: ProcessorInfo;
  rowProps: ReturnType<ReturnType<typeof useDataListKeyboard>['getRowProps']>;
}

export function ProcessorRow({ processor, rowProps }: ProcessorRowProps) {
  const { paths, Link } = useLinkComponent();

  const name = truncateString(processor.name || processor.id, 50);
  const description = truncateString(processor.description ?? '', 200);
  const agentsCount = processor.agentIds?.length ?? 0;
  const phaseSet = new Set(processor.phases || []);

  const linkTo = processor.isWorkflow ? paths.workflowLink(processor.id) + '/graph' : paths.processorLink(processor.id);

  return (
    <DataList.RowLink to={linkTo} LinkComponent={Link} {...rowProps}>
      <DataList.NameCell>{name}</DataList.NameCell>
      <DataList.DescriptionCell>{description}</DataList.DescriptionCell>
      {phaseKeys.map(key => (
        <DataList.TextCell key={key} align="center">
          {phaseSet.has(key) && <IconCheckmark2Medium className="mx-auto size-icon-md" />}
        </DataList.TextCell>
      ))}
      <DataList.TextCell align="center">{agentsCount || ''}</DataList.TextCell>
    </DataList.RowLink>
  );
}
