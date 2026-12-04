import type { ComponentType } from 'react';
import type { RepositoryProvider } from '@/ds/components/RepositoryList/repository-list';

import { GithubIcon } from '@/ds/icons/GithubIcon';
import { GitlabIcon as GitLabIcon } from '@/ds/icons/GitlabIcon';

export const REPOSITORY_PROVIDER_ICONS: Record<RepositoryProvider, ComponentType<{ className?: string }>> = {
  github: GithubIcon,
  gitlab: GitLabIcon,
};
