import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { GATEWAY_API_PAGES } from '../pages'
import { refreshSnapshot } from '../refresh-snapshot'

function buildSpec() {
  const paths: Record<string, unknown> = {}
  for (const id of Object.keys(GATEWAY_API_PAGES)) {
    paths[`/v1/${id}`] = { post: { operationId: id, responses: {} } }
  }
  return { openapi: '3.1.0', info: { title: 'Gateway', version: '1.0.0' }, paths }
}

function mockFetch(spec: unknown) {
  const fetchMock = vi.fn(async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => spec }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('refreshSnapshot', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  test('writes the live spec as the compact snapshot and reports a change', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-snapshot-'))
    const snapshotPath = path.join(dir, 'openapi.snapshot.json')
    const spec = buildSpec()
    mockFetch(spec)
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await expect(refreshSnapshot({ source: 'https://gateway-api.example/openapi.json', snapshotPath })).resolves.toBe(
      true,
    )
    expect(await fs.readFile(snapshotPath, 'utf-8')).toBe(JSON.stringify(spec))
    await fs.rm(dir, { recursive: true, force: true })
  })

  test('leaves the snapshot untouched when the live spec has not changed', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-snapshot-'))
    const snapshotPath = path.join(dir, 'openapi.snapshot.json')
    await fs.writeFile(snapshotPath, JSON.stringify(buildSpec()))
    const before = (await fs.stat(snapshotPath)).mtimeMs
    mockFetch(buildSpec())
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await expect(refreshSnapshot({ source: 'https://gateway-api.example/openapi.json', snapshotPath })).resolves.toBe(
      false,
    )
    expect((await fs.stat(snapshotPath)).mtimeMs).toBe(before)
    await fs.rm(dir, { recursive: true, force: true })
  })

  test('does not replace the snapshot when a mapped operation is missing from the live spec', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-snapshot-'))
    const snapshotPath = path.join(dir, 'openapi.snapshot.json')
    await fs.writeFile(snapshotPath, '{"original":true}')
    const spec = buildSpec()
    delete spec.paths[`/v1/${Object.keys(GATEWAY_API_PAGES)[0]}`]
    mockFetch(spec)

    await expect(refreshSnapshot({ source: 'https://gateway-api.example/openapi.json', snapshotPath })).rejects.toThrow(
      /no longer has/,
    )
    expect(await fs.readFile(snapshotPath, 'utf-8')).toBe('{"original":true}')
    await fs.rm(dir, { recursive: true, force: true })
  })
})
