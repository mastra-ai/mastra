import type { Meta, StoryObj } from '@storybook/react-vite';
import { KeyValueList } from './key-value-list';
import { IconBrain } from '@/ds/icons/central/IconBrain';
import { IconTag } from '@/ds/icons/central/IconTag';
import { IconUser } from '@/ds/icons/central/IconUser';
import { WorkflowIcon } from '@/ds/icons/WorkflowIcon';

const meta: Meta<typeof KeyValueList> = {
  title: 'Design System/Elements/KeyValueList',
  component: KeyValueList,
  parameters: {
    layout: 'centered',
  },
  argTypes: {
    labelsAreHidden: {
      control: { type: 'boolean' },
    },
    isLoading: {
      control: { type: 'boolean' },
    },
  },
};

export default meta;
type Story = StoryObj<typeof KeyValueList>;

const sampleData = [
  {
    key: 'tools',
    label: 'Tools',
    value: '3 tools',
    icon: <IconBrain />,
  },
  {
    key: 'agents',
    label: 'Agents',
    value: '2 agents',
    icon: <IconUser />,
  },
  {
    key: 'workflows',
    label: 'Workflows',
    value: '1 workflow',
    icon: <WorkflowIcon />,
  },
  {
    key: 'tags',
    label: 'Tags',
    value: 'AI, Automation, Productivity',
    icon: <IconTag />,
  },
];

const complexData = [
  {
    key: 'tools',
    label: 'Tools',
    value: [
      { id: '1', name: 'Web Search', path: '/tools/web-search' },
      { id: '2', name: 'File System', path: '/tools/file-system' },
      { id: '3', name: 'Database', path: '/tools/database' },
    ],
    icon: <IconBrain />,
  },
  {
    key: 'agents',
    label: 'Agents',
    value: [
      { id: '1', name: 'Research Agent', path: '/agents/research' },
      { id: '2', name: 'Writing Agent', path: '/agents/writing' },
    ],
    icon: <IconUser />,
  },
  {
    key: 'workflows',
    label: 'Workflows',
    value: [{ id: '1', name: 'Content Creation', path: '/workflows/content' }],
    icon: <WorkflowIcon />,
  },
];

const dataWithDescriptions = [
  {
    key: 'tools',
    label: 'Tools',
    value: [
      {
        id: '1',
        name: 'Web Search',
        path: '/tools/web-search',
        description: 'Searches the web and returns ranked results for a query.',
      },
      {
        id: '2',
        name: 'File System',
        path: '/tools/file-system',
        description: 'Reads and writes files in the local workspace.',
      },
    ],
    icon: <IconBrain />,
  },
  {
    key: 'agents',
    label: 'Agents',
    value: [
      {
        id: '1',
        name: 'Research Agent',
        path: '/agents/research',
        description: 'Gathers and summarizes information from multiple sources.',
      },
    ],
    icon: <IconUser />,
  },
];

const emptyData = [
  {
    key: 'tools',
    label: 'Tools',
    value: '',
    icon: <IconBrain />,
  },
  {
    key: 'agents',
    label: 'Agents',
    value: null,
    icon: <IconUser />,
  },
];

export const Default: Story = {
  args: {
    data: sampleData,
  },
};

export const WithLinks: Story = {
  args: {
    data: complexData,
  },
};

/**
 * Relation items that carry a `description` render inside a hover card
 * (`@base-ui/react/preview-card`). Hover a linked value to reveal it.
 */
export const WithRelationHoverCards: Story = {
  args: {
    data: dataWithDescriptions,
  },
};

export const EmptyValues: Story = {
  args: {
    data: emptyData,
  },
};

export const Loading: Story = {
  args: {
    data: sampleData,
    isLoading: true,
  },
};

export const HiddenLabels: Story = {
  args: {
    data: sampleData,
    labelsAreHidden: true,
  },
};

/** `columns="even"` gives labels and values half the width each, so short values line up as in a table of settings. */
export const EvenColumns: Story = {
  args: {
    data: sampleData,
    columns: 'even',
  },
};

export const SingleItem: Story = {
  args: {
    data: sampleData.slice(0, 1),
  },
};
