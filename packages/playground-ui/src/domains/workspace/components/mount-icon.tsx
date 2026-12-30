import type { WorkspaceFsListResponse } from '@mastra/client-js';
import { AmazonIcon, AzureIcon, GoogleIcon } from '@/ds/icons';
import { IconCloud } from '@/ds/icons/central/IconCloud';
import { IconFolder1 } from '@/ds/icons/central/IconFolder1';
import { IconServer1 } from '@/ds/icons/central/IconServer1';
import { IconStorage } from '@/ds/icons/central/IconStorage';

export type WorkspaceMount = NonNullable<WorkspaceFsListResponse['entries'][number]['mount']>;

/** Provider glyph for a mounted folder; falls back to a generic cloud. */
export function MountIcon({ mount }: { mount: WorkspaceMount }) {
  switch (mount.icon || mount.provider) {
    case 'aws-s3':
    case 's3':
      return <AmazonIcon />;
    case 'google-cloud':
    case 'google-cloud-storage':
    case 'gcs':
      return <GoogleIcon />;
    case 'azure-blob':
    case 'azure':
      return <AzureIcon />;
    case 'cloudflare':
    case 'cloudflare-r2':
    case 'r2':
      return <IconCloud tone="orange" />;
    case 'neon':
      return <IconCloud tone="green" />;
    case 'minio':
      return <IconStorage tone="red" />;
    case 'database':
      return <IconServer1 tone="green" />;
    case 'local':
    case 'folder':
      return <IconFolder1 tone="amber" />;
    case 'hard-drive':
      return <IconStorage tone="muted" />;
    default:
      return <IconCloud tone="muted" />;
  }
}
