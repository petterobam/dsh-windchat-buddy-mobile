import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installRemotePlugin } from '../src/remote-plugin-install.js'
import type { LocalTypertGateway } from '../src/typert-gateway-contract.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function archive(manifest: Record<string, unknown>, extra: Record<string, Uint8Array> = {}): Uint8Array {
  return zipSync({
    'package.json': new TextEncoder().encode(JSON.stringify(manifest)),
    'lib/index.js': new TextEncoder().encode('export function apply() {}'),
    ...extra,
  })
}

function gateway(rows: unknown[] = [], result: unknown = { application: 'restart-required', bundle: 'dsh-plugin-example' }) {
  const dispatch = vi.fn(async (endpoint: string, _payload?: unknown) => {
    if (endpoint === 'pluginManager/listBundles') return { ok: true as const, value: rows }
    if (endpoint === 'pluginManager/removeBundle') return { ok: true as const, value: { application: 'applied' } }
    return { ok: true as const, value: result }
  })
  return { dispatch } as unknown as LocalTypertGateway & { dispatch: typeof dispatch }
}

describe('remote plugin installation', () => {
  it('downloads, hashes, extracts and installs the selected ZIP', async () => {
    const root = await mkdtemp(join(tmpdir(), 'remote-plugin-install-'))
    roots.push(root)
    const bytes = archive({ name: 'dsh-plugin-example', version: '1.2.0' })
    const checksumSha256 = createHash('sha256').update(bytes).digest('hex')
    const fake = gateway()
    const value = await installRemotePlugin({
      archiveUrl: 'https://aigc-oss.huacemedia.com/upload/wind-chat/plugins/dsh-plugin-example/1.2.0.zip',
      checksumSha256,
      name: 'dsh-plugin-example',
      version: '1.2.0',
      requestId: 'install-1',
    }, {
      gateway: fake,
      dshHome: root,
      fetchImpl: vi.fn(async () => new Response(bytes as unknown as BodyInit, { status: 200 })),
    })
    expect(value).toMatchObject({ application: 'restart-required' })
    const install = fake.dispatch.mock.calls.find(([endpoint]) => endpoint === 'pluginManager/installBundle')
    expect(install?.[1]).toMatchObject({ args: { options: { enabled: true, saveExact: true, requestId: 'install-1' } } })
    const spec = (install?.[1] as { args: { spec: string } }).args.spec
    expect(spec.startsWith('file:')).toBe(true)
    const installed = JSON.parse(await readFile(join(spec.slice(5), 'package.json'), 'utf8'))
    expect(installed).toMatchObject({ name: 'dsh-plugin-example', version: '1.2.0' })
  })

  it('rejects a checksum mismatch before invoking the plugin manager', async () => {
    const root = await mkdtemp(join(tmpdir(), 'remote-plugin-install-'))
    roots.push(root)
    const fake = gateway()
    await expect(installRemotePlugin({
      archiveUrl: 'https://aigc-oss.huacemedia.com/upload/wind-chat/plugins/dsh-plugin-example/1.2.0.zip',
      checksumSha256: '0'.repeat(64),
      name: 'dsh-plugin-example',
      version: '1.2.0',
    }, {
      gateway: fake,
      dshHome: root,
      fetchImpl: vi.fn(async () => new Response(archive({ name: 'dsh-plugin-example', version: '1.2.0' }) as unknown as BodyInit, { status: 200 })),
    })).rejects.toThrow('checksum')
    expect(fake.dispatch).not.toHaveBeenCalled()
  })

  it('removes the installed bundle before a replacement and keeps the archive directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'remote-plugin-install-'))
    roots.push(root)
    const bytes = archive({ name: 'dsh-plugin-example', version: '1.2.0' })
    const fake = gateway([{ name: 'dsh-plugin-example' }])
    await installRemotePlugin({
      archiveUrl: 'https://aigc-oss.huacemedia.com/upload/wind-chat/plugins/dsh-plugin-example/1.2.0.zip',
      checksumSha256: createHash('sha256').update(bytes).digest('hex'),
      name: 'dsh-plugin-example',
      version: '1.2.0',
      replaceInstalled: true,
    }, {
      gateway: fake,
      dshHome: root,
      fetchImpl: vi.fn(async () => new Response(bytes as unknown as BodyInit, { status: 200 })),
    })
    expect(fake.dispatch.mock.calls.map(([endpoint]) => endpoint)).toEqual([
      'pluginManager/listBundles',
      'pluginManager/removeBundle',
      'pluginManager/installBundle',
    ])
  })

  it('rejects non-catalog hosts and unsafe archive paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'remote-plugin-install-'))
    roots.push(root)
    const fake = gateway()
    await expect(installRemotePlugin({
      archiveUrl: 'https://evil.example/upload/wind-chat/plugins/x/1.2.0.zip',
      checksumSha256: '0'.repeat(64),
      name: 'dsh-plugin-example',
      version: '1.2.0',
    }, { gateway: fake, dshHome: root })).rejects.toThrow('allowed HTTPS host')

    const bytes = archive({ name: 'dsh-plugin-example', version: '1.2.0' }, { '../escape': new Uint8Array([1]) })
    await expect(installRemotePlugin({
      archiveUrl: 'https://aigc-oss.huacemedia.com/upload/wind-chat/plugins/dsh-plugin-example/1.2.0.zip',
      checksumSha256: createHash('sha256').update(bytes).digest('hex'),
      name: 'dsh-plugin-example',
      version: '1.2.0',
    }, {
      gateway: fake,
      dshHome: root,
      fetchImpl: vi.fn(async () => new Response(bytes as unknown as BodyInit, { status: 200 })),
    })).rejects.toThrow('path escape')
  })
})
