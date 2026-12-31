import { lstat, mkdir, readFile, realpath, rmdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { coreFeatures } from '@mastra/core/features';

export interface KnowledgeOwnerConfig {
  id: string;
  directory: string;
  mode: 'create' | 'reopen';
  /** Trusted deployment check. Never derive this result from a request. */
  verifyIsolation: (
    directory: string,
  ) => Promise<{ serviceUid: number; sharedRawAccess: boolean; otherWriters: number }>;
}

export async function acquireKnowledgeOwner(config: KnowledgeOwnerConfig) {
  if (!coreFeatures.has('knowledge-page-records-v1')) throw new Error('Unsupported Knowledge format.');
  const uid = process.geteuid?.();
  const { directory, mode } = config;
  if (
    !uid ||
    !isAbsolute(directory) ||
    !['create', 'reopen'].includes(mode) ||
    'url' in config ||
    'client' in config ||
    'syncUrl' in config
  ) {
    throw new Error('Expected a private local directory and dedicated non-root service identity.');
  }
  const isolation = await config.verifyIsolation(directory);
  if (isolation.serviceUid !== uid || isolation.sharedRawAccess !== false || isolation.otherWriters !== 0) {
    throw new Error('Exclusive Knowledge writer isolation not established.');
  }
  if (mode === 'create') await mkdir(directory, { mode: 0o700 });
  const dir = await lstat(directory);
  if (
    !dir.isDirectory() ||
    dir.uid !== uid ||
    (dir.mode & 0o777) !== 0o700 ||
    (await realpath(directory)) !== resolve(directory)
  ) {
    throw new Error('Expected a private service-owned directory.');
  }
  // Never reclaim a stale lock automatically: a disconnected owner may still have an open client.
  const lock = join(directory, 'owner.lock');
  await mkdir(lock, { mode: 0o700 });
  const release = () => rmdir(lock);
  const database = join(directory, 'knowledge.db');
  const floor = join(directory, 'format');
  try {
    if (mode === 'create') {
      await writeFile(floor, 'pageRecordsV1', { flag: 'wx', mode: 0o600, flush: true });
      await writeFile(database, '', { flag: 'wx', mode: 0o600 });
    }
    for (const file of [floor, database]) {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
        throw new Error('Unsafe Knowledge owner file.');
      }
    }
    if ((await readFile(floor, 'utf8')) !== 'pageRecordsV1') throw new Error('Unsupported Knowledge format.');
    return { url: pathToFileURL(database).href, release };
  } catch (error) {
    await release();
    throw error;
  }
}
