export type DatasetItemsSortKey = 'createdAt';

export interface DatasetItemsColumn {
  name: string;
  label: string;
  size: string;
  sortKey?: DatasetItemsSortKey;
}

export const COLUMNS: DatasetItemsColumn[] = [
  { name: 'id', label: 'ID', size: '7rem' },
  { name: 'input', label: 'Input', size: 'minmax(10rem,1fr)' },
  { name: 'groundTruth', label: 'Ground Truth', size: 'minmax(10rem,1fr)' },
  { name: 'trajectory', label: 'Trajectory', size: '8rem' },
  { name: 'date', label: 'Created', size: '10rem', sortKey: 'createdAt' },
];

export const datasetItemsGridColumns = (selectable: boolean) =>
  [selectable ? 'auto' : '', ...COLUMNS.map(column => column.size)].filter(Boolean).join(' ');
