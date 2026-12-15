import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')

describe('Desktop bundle identity', () => {
  it.each([
    'cordis.patch.yml',
    'packages/plugin/cordis.patch.yml',
  ])('%s uses a package-scoped loader row', path => {
    const patch = readFileSync(join(repositoryRoot, path), 'utf8')

    expect(patch).toMatch(/^\s*- id: dsh-windchat-buddy-mobile$/m)
    expect(patch).toMatch(/^\s*name: ['"]?dsh-windchat-buddy-mobile['"]?$/m)
  })

  it('does not reuse the legacy Remote row id', () => {
    const client = readFileSync(join(repositoryRoot, 'packages/plugin/src/client.ts'), 'utf8')

    expect(client).toContain("key: 'dsh-windchat-buddy-mobile#dsh-windchat-buddy-mobile'")
    expect(client).not.toContain("key: 'ds-harness-remote#ds-harness-remote'")
  })

  it('renders management content in the permanent Remote Collaboration panel and keeps the footer mount entryless', () => {
    const client = readFileSync(join(repositoryRoot, 'packages/plugin/src/client.ts'), 'utf8')

    expect(client).toContain("ctx.slots.inject('desktop.remote-collaboration.view'")
    expect(client).toContain("id: 'windchat-buddy-mobile'")
    expect(client).toContain("name: 'settings.section'")
    expect(client).toContain('entryless: true')
  })

  it('uses a full-page header and a dedicated Host Share form layout', () => {
    const settings = readFileSync(join(repositoryRoot, 'packages/plugin/src/client/settings.ts'), 'utf8')
    const hostShares = readFileSync(join(repositoryRoot, 'packages/plugin/src/client/host-shares.ts'), 'utf8')
    const shell = readFileSync(join(repositoryRoot, 'packages/plugin/src/client/shell.ts'), 'utf8')

    expect(settings).toContain("className: 'dshRemotePageHeader'")
    expect(hostShares).toContain("className: 'dshRemoteHostSharesForm'")
    expect(hostShares).not.toContain("className: 'dshRemotePairingCodeForm'")
    expect(shell).toContain('.dshRemoteHostSharesForm{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))')
    expect(shell).toContain('overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable')
    expect(shell).toContain('height:100%;min-width:0;min-height:0;max-width:none;max-height:100%')
  })
})
