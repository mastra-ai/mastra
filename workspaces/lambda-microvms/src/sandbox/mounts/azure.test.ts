import { describe, expect, it } from 'vitest';
import { mountAzure } from './azure';
import type { MountContext } from './types';

/** The blobfuse2 config the mount writes, from a context that records the commands and their stdin. */
async function configFor(config: Parameters<typeof mountAzure>[1]): Promise<string> {
  const written: string[] = [];
  const ctx: MountContext = {
    run: async (_command, options) => {
      if (options?.stdin !== undefined) written.push(options.stdin);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
  };
  await mountAzure('/mnt/blob', config, ctx).catch(() => {});
  return written.find(w => w.includes('container:')) ?? '';
}

describe('Azure Blob mounts', () => {
  it('points the default endpoint at the account it authenticates as, an explicit accountName first', async () => {
    const yaml = await configFor({
      type: 'azure-blob',
      container: 'data',
      accountName: 'accountb',
      connectionString:
        'DefaultEndpointsProtocol=https;AccountName=accounta;AccountKey=a2V5;EndpointSuffix=core.windows.net',
    });
    expect(yaml).toContain('account-name: "accountb"');
    expect(yaml).toContain('endpoint: "https://accountb.blob.core.windows.net"');
    expect(yaml).not.toContain('accounta');
  });

  it('keeps an explicit BlobEndpoint from the connection string', async () => {
    const yaml = await configFor({
      type: 'azure-blob',
      container: 'data',
      connectionString: 'AccountName=accounta;AccountKey=a2V5;BlobEndpoint=https://blobs.example.com/',
    });
    expect(yaml).toContain('endpoint: "https://blobs.example.com"');
  });
});
