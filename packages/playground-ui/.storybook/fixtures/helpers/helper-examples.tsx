import { InlineCode } from '@/ds/components/InlineCode';
import { Table } from '@/ds/components/Table';
import { Txt } from '@/ds/components/Txt';

export type HelperExample = readonly [call: string, result: string | number | boolean | undefined];

export function HelperExamples({ examples }: { examples: readonly HelperExample[] }) {
  return (
    <div className="w-full max-w-2xl">
      <Table>
        <Table.Header>
          <Table.Row>
            <Table.Head>Call</Table.Head>
            <Table.Head>Result</Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {examples.map(([call, result]) => (
            <Table.Row key={call}>
              <Table.Cell>
                <InlineCode>{call}</InlineCode>
              </Table.Cell>
              <Table.Cell>
                <Txt font="mono">{result === undefined ? 'undefined' : String(result)}</Txt>
              </Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
    </div>
  );
}
