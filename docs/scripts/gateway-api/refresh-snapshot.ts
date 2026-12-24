import fs from 'fs/promises'
import path from 'path'
import { DOCS_ROOT, SPEC_URL } from './constants'
import { isDirectRun } from '../is-direct-run'
import { fetchSpec, SNAPSHOT_PATH, transformSpec } from './generate'

/**
 * Refreshes `openapi.snapshot.json` from the live Gateway API.
 *
 * `pnpm build`, `pnpm dev`, and `pnpm check` generate pages from the snapshot. Run this script (or let the
 * scheduled refresh-gateway-api-snapshot workflow run it) when the live API changes; the next build regenerates
 * the pages from the updated snapshot.
 *
 * Usage:
 *   pnpm refresh:gateway-api-snapshot
 */
export async function refreshSnapshot({
  source = SPEC_URL,
  snapshotPath = SNAPSHOT_PATH,
}: { source?: string; snapshotPath?: string } = {}): Promise<boolean> {
  const spec = await fetchSpec(source)
  // Reject a spec that removed an operation listed in pages.ts before replacing the working snapshot.
  transformSpec(structuredClone(spec))

  const next = JSON.stringify(spec)
  const current = await fs.readFile(snapshotPath, 'utf-8').catch(() => undefined)
  const relativePath = path.relative(DOCS_ROOT, snapshotPath)

  if (current === next) {
    console.log(`[gateway-api] ${relativePath} is up to date`)
    return false
  }

  await fs.mkdir(path.dirname(snapshotPath), { recursive: true })
  await fs.writeFile(snapshotPath, next)
  console.log(`[gateway-api] Updated ${relativePath} from ${source}`)
  return true
}

if (isDirectRun(import.meta.url)) {
  refreshSnapshot().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
