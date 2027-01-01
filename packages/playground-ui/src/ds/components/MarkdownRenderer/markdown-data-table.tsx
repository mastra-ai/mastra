import { MarkdownTable } from './markdown-table';

import './markdown-renderer.css';

export interface MarkdownDataTableProps {
  columns: readonly string[];
  /** One cell per column, in column order. A row still streaming in can be short, or missing. */
  rows: readonly (readonly (string | number)[] | undefined)[];
}

/**
 * The table `MarkdownRenderer` draws, for rows that come as data rather than as markdown. Cells show as they are: a
 * `|` or a `*` in one is not syntax.
 */
export function MarkdownDataTable({ columns, rows }: MarkdownDataTableProps) {
  return (
    <div className="mastra-markdown">
      <MarkdownTable>
        <thead>
          <tr>
            {columns.map((column, index) => (
              <th key={index}>{column}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((cells, rowIndex) => (
            <tr key={rowIndex}>
              {columns.map((_, cellIndex) => (
                <td key={cellIndex}>{cells?.[cellIndex]}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </MarkdownTable>
    </div>
  );
}
