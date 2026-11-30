import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { AddRepositoryDialog } from './add-repository-dialog';
import type { AddRepositoryDialogProps, AddRepositoryOption } from './add-repository-dialog';
import { Button } from '@/ds/components/Button';

const REPOSITORIES: AddRepositoryOption[] = [
  { key: '1:10', fullName: 'acme/web', provider: 'github', private: true, defaultBranch: 'main' },
  { key: '1:11', fullName: 'acme/api', provider: 'github', private: true, defaultBranch: 'main' },
  { key: '1:12', fullName: 'acme/design-system', provider: 'github', private: false, defaultBranch: 'develop' },
  { key: '1:13', fullName: 'acme/infrastructure-terraform-modules-shared', provider: 'github', private: true },
  { key: '1:14', fullName: 'acme/docs', provider: 'github', private: false, defaultBranch: 'main' },
];

type DemoProps = Partial<Omit<AddRepositoryDialogProps, 'open' | 'onOpenChange' | 'query' | 'onQueryChange'>>;

function Demo(props: DemoProps) {
  const [open, setOpen] = useState(true);
  const [query, setQuery] = useState('');
  const repositories = (props.repositories ?? REPOSITORIES).filter(repo =>
    repo.fullName.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <Button onClick={() => setOpen(true)}>Add repository</Button>
      <AddRepositoryDialog
        open={open}
        onOpenChange={setOpen}
        query={query}
        onQueryChange={setQuery}
        onRefresh={() => undefined}
        emptyMessage={query ? 'No repositories match your search.' : 'No more repositories available.'}
        onAdd={() => setOpen(false)}
        {...props}
        repositories={repositories}
      />
    </>
  );
}

const meta = {
  title: 'Composite/AddRepositoryDialog',
  component: Demo,
  parameters: { layout: 'centered' },
} satisfies Meta<typeof Demo>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Loading: Story = { args: { loading: true } };
export const Adding: Story = { args: { addingKey: '1:11' } };
export const Empty: Story = { args: { repositories: [] } };
export const Failed: Story = { args: { repositories: [], error: "Couldn't load repositories from GitHub." } };
