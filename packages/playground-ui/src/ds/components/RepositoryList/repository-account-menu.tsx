import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { InputGroupButton } from '@/ds/components/InputGroup';
import { IconFilter2 } from '@/ds/icons/central/IconFilter2';

export interface RepositoryAccount {
  key: string;
  name: string;
}

const ALL_ACCOUNTS = 'all';

export interface RepositoryAccountMenuProps {
  accounts: RepositoryAccount[];
  /** Key of the account being shown, or undefined for every account. */
  accountKey?: string;
  onAccountKeyChange: (accountKey: string | undefined) => void;
}

/** Narrows a repository search to one account. Render in `SearchInput`'s `action` slot. */
export function RepositoryAccountMenu({ accounts, accountKey, onAccountKeyChange }: RepositoryAccountMenuProps) {
  const picked = accounts.find(account => account.key === accountKey);
  const options = [
    { value: ALL_ACCOUNTS, label: 'All accounts' },
    ...accounts.map(account => ({ value: account.key, label: account.name })),
  ];

  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <InputGroupButton
            size={picked ? 'sm' : 'icon-sm'}
            aria-label={picked ? `Filter by account, showing ${picked.name}` : 'Filter by account'}
            variant={picked ? 'subtle' : 'ghost'}
            className={picked ? 'max-w-40' : undefined}
          >
            <IconFilter2 />
            {picked && (
              <span aria-hidden="true" className="hidden truncate sm:inline">
                {picked.name}
              </span>
            )}
          </InputGroupButton>
        }
      />
      <DropdownMenu.Content align="end" className="w-60">
        <DropdownMenu.Label>Accounts</DropdownMenu.Label>
        <DropdownMenu.RadioOptions
          options={options}
          value={accountKey ?? ALL_ACCOUNTS}
          onValueChange={value => onAccountKeyChange(value === ALL_ACCOUNTS ? undefined : value)}
        />
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
