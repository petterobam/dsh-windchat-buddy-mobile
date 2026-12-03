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

  it('moves the visible entry into Settings and keeps the footer mount entryless', () => {
    const client = readFileSync(join(repositoryRoot, 'packages/plugin/src/client.ts'), 'utf8')

    expect(client).toContain("ctx.slots.inject('settings.section'")
    expect(client).toContain("id: 'windchat-buddy-mobile'")
    expect(client).toContain('entryless: true')
  })
})
