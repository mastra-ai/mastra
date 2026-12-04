import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { AddRepositoryDialog } from './add-repository-dialog';
import type { AddRepositoryDialogProps, AddRepositoryOption } from './add-repository-dialog';
import { RepositoryAccountMenu } from './repository-account-menu';
import type { RepositoryAccount } from './repository-account-menu';
import { Button } from '@/ds/components/Button';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';

const REPOSITORIES: AddRepositoryOption[] = [
  { key: '1:10', fullName: 'acme/web', provider: 'github', private: true, defaultBranch: 'main' },
  { key: '1:11', fullName: 'acme/api', provider: 'github', private: true, defaultBranch: 'main' },
  { key: '1:12', fullName: 'acme/design-system', provider: 'github', private: false, defaultBranch: 'develop' },
  { key: '1:13', fullName: 'acme/infrastructure-terraform-modules-shared', provider: 'github', private: true },
  { key: '1:14', fullName: 'acme/docs', provider: 'github', private: false, defaultBranch: 'main' },
  { key: '2:20', fullName: 'acme-labs/prototypes', provider: 'github', private: true, defaultBranch: 'main' },
  { key: '2:21', fullName: 'acme-labs/eval-harness', provider: 'github', private: true, defaultBranch: 'main' },
];

const ACCOUNTS: RepositoryAccount[] = [
  { key: '1', name: 'acme' },
  { key: '2', name: 'acme-labs' },
];

type DemoProps = Partial<
  Omit<AddRepositoryDialogProps, 'open' | 'onOpenChange' | 'query' | 'onQueryChange' | 'searchAction' | 'footerAction'>
> & { accounts?: RepositoryAccount[]; accountKey?: string };

function Demo({ accounts = ACCOUNTS, accountKey: initialAccountKey, ...props }: DemoProps) {
  const [open, setOpen] = useState(true);
  const [query, setQuery] = useState('');
  const [accountKey, setAccountKey] = useState(initialAccountKey);
  const adding = props.addingKey !== undefined;
  const repositories = (props.repositories ?? REPOSITORIES).filter(
    repo =>
      repo.fullName.toLowerCase().includes(query.trim().toLowerCase()) &&
      (!accountKey || repo.key.startsWith(`${accountKey}:`)),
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
        searchAction={
          accounts.length > 1 && (
            <RepositoryAccountMenu accounts={accounts} accountKey={accountKey} onAccountKeyChange={setAccountKey} />
          )
        }
        footerAction={
          <Button icon={<IconPlusMedium />} disabled={adding} onClick={() => undefined}>
            Connect account
          </Button>
        }
        repositories={repositories}
      />
    </>
  );
}

const meta = {
  title: 'Design System/Composite/AddRepositoryDialog',
  component: Demo,
  parameters: { layout: 'centered' },
} satisfies Meta<typeof Demo>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const FilteredByAccount: Story = { args: { accountKey: '2' } };
export const OneAccount: Story = { args: { accounts: ACCOUNTS.slice(0, 1) } };
export const Loading: Story = { args: { loading: true } };
export const Adding: Story = { args: { addingKey: '1:11' } };
export const Empty: Story = { args: { repositories: [] } };
export const Failed: Story = { args: { repositories: [], error: "Couldn't load repositories from GitHub." } };
