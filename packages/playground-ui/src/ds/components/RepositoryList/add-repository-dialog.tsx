import { useRef } from 'react';
import type { ReactNode } from 'react';

import { AvailableRepositories } from './available-repositories';
import { RepositoryAccountMenu } from './repository-account-menu';
import type { RepositoryAccount } from './repository-account-menu';
import type { RepositoryProvider } from './repository-list';
import { Button } from '@/ds/components/Button';
import {
  Dialog,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';
import { Notice } from '@/ds/components/Notice';
import { SearchInput } from '@/ds/components/SearchInput';
import { IconArrowRotateClockwise } from '@/ds/icons/central/IconArrowRotateClockwise';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';

export interface AddRepositoryOption {
  /** Unique across providers. */
  key: string;
  fullName: string;
  provider: RepositoryProvider;
  /** Shown as Private/Public when known. */
  private?: boolean;
  defaultBranch?: string | null;
}

export interface AddRepositoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Already filtered: linked repositories and non-matches removed. */
  repositories: AddRepositoryOption[];
  query: string;
  onQueryChange: (query: string) => void;
  loading?: boolean;
  error?: string;
  /** Extra notices above the list, such as a provider that could not be reached. */
  notices?: ReactNode;
  /** Shown instead of the list when nothing can be searched. */
  unavailableMessage?: ReactNode;
  /** Shown when the list is empty. */
  emptyMessage: ReactNode;
  onRefresh?: () => void;
  refreshLabel?: string;
  refreshing?: boolean;
  /** Accounts the repositories come from. With two or more, the search field gets an account filter. */
  accounts?: RepositoryAccount[];
  /** Key of the account the list is narrowed to, or undefined for every account. */
  accountKey?: string;
  onAccountKeyChange?: (accountKey: string | undefined) => void;
  /** Adds an account to pick repositories from, such as installing a GitHub App on another organization. */
  onConnectAccount?: () => void;
  connectAccountLabel?: string;
  connectingAccount?: boolean;
  /** Key of the repository being added; the dialog stays open and disabled meanwhile. */
  addingKey?: string;
  onAdd: (repository: AddRepositoryOption) => void;
}

/** Searches available repositories and adds one. */
export function AddRepositoryDialog({
  open,
  onOpenChange,
  repositories,
  query,
  onQueryChange,
  loading,
  error,
  notices,
  unavailableMessage,
  emptyMessage,
  onRefresh,
  refreshLabel = 'Refresh repositories',
  refreshing,
  accounts = [],
  accountKey,
  onAccountKeyChange,
  onConnectAccount,
  connectAccountLabel = 'Connect account',
  connectingAccount,
  addingKey,
  onAdd,
}: AddRepositoryDialogProps) {
  const searchInput = useRef<HTMLInputElement>(null);
  const adding = addingKey !== undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={adding}>
      <DialogContent initialFocus={searchInput} showCloseButton={!adding} aria-busy={adding || undefined}>
        <DialogHeader>
          <DialogTitle>Add repository</DialogTitle>
        </DialogHeader>
        <div className="flex shrink-0 items-center gap-2 px-5 py-2">
          <SearchInput
            label="Search repositories"
            placeholder="Search repositories"
            value={query}
            onValueChange={onQueryChange}
            ref={searchInput}
            disabled={adding}
            className="min-w-0 flex-1"
            action={
              accounts.length > 1 && onAccountKeyChange ? (
                <RepositoryAccountMenu
                  accounts={accounts}
                  accountKey={accountKey}
                  onAccountKeyChange={onAccountKeyChange}
                />
              ) : undefined
            }
          />
          {onRefresh && (
            <Button variant="ghost" size="icon-md" aria-label={refreshLabel} onClick={onRefresh} loading={refreshing}>
              <IconArrowRotateClockwise />
            </Button>
          )}
        </div>
        <DialogBody>
          {error && <Notice variant="destructive">{error}</Notice>}
          {notices}
          <AvailableRepositories
            repositories={repositories}
            loading={loading}
            showEmpty={!error}
            unavailableMessage={unavailableMessage}
            emptyMessage={emptyMessage}
            addingKey={addingKey}
            onAdd={onAdd}
          />
        </DialogBody>
        <DialogFooter>
          {onConnectAccount && (
            <Button
              className="mr-auto"
              icon={<IconPlusMedium />}
              disabled={adding}
              loading={connectingAccount}
              onClick={onConnectAccount}
            >
              {connectAccountLabel}
            </Button>
          )}
          <DialogCancel>Cancel</DialogCancel>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
